import { callLlm, buildNewWordsPrompt, NEW_WORDS_SYSTEM_PROMPT } from '../lib/llmProviders.js';
import { loadLlmSettings } from '../lib/settings.js';
import { reserveTokens } from '../lib/tokenCounter.js';
import { isKanji } from '../lib/textProcessing.js';
import { reportFailure, reportSuccess } from './llmStatus.js';
import {
    buildRewritePrompt,
    rewriteSystemPrompt,
    parseRewrites,
    effectiveGrammarLevel,
    REWRITE_SCHEMA,
} from '../lib/rewrite.js';
import {
    rewriteKey,
    getRewrite,
    setRewrite,
    claimPending,
    getPending,
    unwant,
    isWanted,
    settlePending,
    loadCache,
} from '../lib/translationCache.js';

// Models think before answering, so a call's time grows with its batch: ~300 chars (3-4
// sentences) stays well inside the timeout, and more of them run at once.
const BATCH_CHARS = 300;
const MAX_PARALLEL = 6;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;
// Long waits would outlive the service worker's idle timeout.
const MAX_RETRY_DELAY_MS = 10000;

/** OpenWebUI usually runs locally without a key; every provider needs a model. */
export const llmConfigured = settings =>
    Boolean(settings.llmModel) && Boolean(settings.apiKey || settings.llmProvider === 'openwebui');

const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const abort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    };
    if (signal.aborted) return abort();
    const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
});
const estimateTokens = chars => Math.ceil(chars / 4);

const batchByChars = sentences => {
    const batches = [];
    let current = [];
    let size = 0;
    sentences.forEach(s => {
        if (current.length && size + s.text.length > BATCH_CHARS) {
            batches.push(current);
            current = [];
            size = 0;
        }
        current.push(s);
        size += s.text.length;
    });
    if (current.length) batches.push(current);
    return batches;
};

const rewriteBatch = async (batch, { vocab, lang, level, settings }, signal) => {
    const system = rewriteSystemPrompt(level);
    const prompt = buildRewritePrompt(batch, vocab, lang);
    const limit = await reserveTokens(
        settings,
        estimateTokens(system.length + prompt.length),
        estimateTokens(prompt.length * 2)
    );
    if (!limit.allowed) throw new Error(limit.reason);
    try {
        return parseRewrites(await callLlm(settings, { system, prompt, schema: REWRITE_SCHEMA, signal }), batch, level, vocab, lang);
    } finally {
        limit.release();
    }
};

const isTimeout = err => err?.name === 'TimeoutError';
const isAbort = err => err?.name === 'AbortError';

// Timeouts get one retry of their own, as two smaller batches.
const rewriteWithRetries = async (batch, context, signal) => {
    for (let attempt = 1; ; attempt++) {
        try {
            return await rewriteBatch(batch, context, signal);
        } catch (err) {
            const delay = err.retryAfterMs ?? RETRY_DELAY_MS * 2 ** attempt;
            // Retrying before the provider's retry-after would only be refused again.
            if (!err.retryable || attempt >= MAX_RETRIES || delay > MAX_RETRY_DELAY_MS) throw err;
            await sleep(delay, signal);
        }
    }
};

// One queue for every tab. Free slots go to on-screen sentences first, then to the newest
// request: what the reader looks at now, not what they scrolled past.
const queue = [];
const running = new Set();
const before = (a, b) => Number(b.visible) - Number(a.visible) || b.request.seq - a.request.seq;
let requestSeq = 0;

const pump = () => {
    while (running.size < MAX_PARALLEL && queue.length) {
        queue.sort(before);
        const task = queue.shift();
        running.add(task);
        runTask(task).finally(() => {
            running.delete(task);
            task.request.taskDone();
            pump();
        });
    }
};

const enqueue = tasks => {
    tasks.forEach(task => task.request.tasks++);
    queue.push(...tasks);
    pump();
};

const runTask = async task => {
    const { request, visible } = task;
    // Sentences nobody wants any more are dropped before their call starts.
    const batch = task.batch.filter(s => isWanted(s.cacheKey));
    task.batch.filter(s => !batch.includes(s)).forEach(s => settlePending(s.cacheKey, null));
    if (!batch.length) return;
    task.batch = batch;
    task.controller = new AbortController();

    const rewrites = {};
    let requeued = [];
    try {
        request.called = true;
        const parsed = await rewriteWithRetries(batch, request.context, task.controller.signal);
        if (!parsed) request.failure = 'the reply was not the requested JSON';
        batch.forEach(s => {
            const segments = parsed?.[s.id];
            if (segments) {
                setRewrite(s.cacheKey, segments);
                request.accepted++;
                rewrites[s.id] = segments;
            }
        });
    } catch (err) {
        if (isTimeout(err) && !task.retry) {
            requeued = batch;
            const half = Math.ceil(batch.length / 2);
            const halves = batch.length > 1 ? [batch.slice(0, half), batch.slice(half)] : [batch];
            enqueue(halves.map(part => ({ batch: part, request, visible, retry: true })));
        } else if (isAbort(err)) {
            // Someone may have asked for these again while the abort landed.
            requeued = batch.filter(s => isWanted(s.cacheKey));
            // Whoever re-asked is most likely looking at them.
            if (requeued.length) enqueue([{ ...task, batch: requeued, visible: true }]);
        } else {
            console.error('Rewrite batch failed, using local replacement:', err);
            request.failure = err.message;
        }
    } finally {
        batch.filter(s => !requeued.includes(s)).forEach(s => {
            settlePending(s.cacheKey, null);
            rewrites[s.id] ??= null;
        });
        request.send(rewrites);
    }
};

// Calls already running finish (their results are cached) unless nobody wants any of them.
const abortUnwanted = () => running.forEach(task => {
    if (task.controller && !task.batch.some(s => isWanted(s.cacheKey))) task.controller.abort();
});

// A page can make any number of endless "sentences", each a new paid call.
export const MAX_SENTENCE_CHARS = 500;

/**
 * Streams {type: 'PARTIAL_RESULT', rewrites: {id: segments | null}} then
 * {type: 'TRANSLATION_COMPLETE'}. null means the rewrite definitively failed.
 * Sentences may carry `visible: true` when on screen, which puts them first.
 * @param {{send: (msg) => boolean, onCancel: (fn: (ids?: string[]) => void) => void}} channel
 *   onCancel's callback gets the ids no longer wanted, or nothing for all of them.
 */
export async function handleRewrite({ sentences: asked, vocab, lang, grammarLevel }, channel) {
    const level = effectiveGrammarLevel(grammarLevel);
    const send = rewrites => Object.keys(rewrites).length && channel.send({ type: 'PARTIAL_RESULT', rewrites });
    const settings = await loadLlmSettings();
    const local = asked.filter(s => !llmConfigured(settings) || s.text.length > MAX_SENTENCE_CHARS);
    send(Object.fromEntries(local.map(s => [s.id, null])));
    const sentences = asked.filter(s => !local.includes(s));
    if (!sentences.length) {
        channel.send({ type: 'TRANSLATION_COMPLETE' });
        return;
    }

    await loadCache();
    let finished;
    const request = {
        seq: ++requestSeq,
        context: { vocab, lang, level, settings },
        send,
        tasks: 0,
        called: false,
        accepted: 0,
        failure: null,
        done: new Promise(resolve => { finished = resolve; }),
        taskDone: () => --request.tasks || finished(),
    };
    const model = `${settings.llmProvider}/${settings.llmModel}`;
    const keyed = sentences.map(s => ({ ...s, cacheKey: rewriteKey(s.text, s.candidates, level, vocab, lang, model) }));

    const cached = {};
    const waiting = [];
    const toFetch = [];
    keyed.forEach(s => {
        const hit = getRewrite(s.cacheKey);
        if (hit) cached[s.id] = hit;
        else if (claimPending(s.cacheKey, request)) toFetch.push(s);
        else waiting.push(getPending(s.cacheKey).then(segments => send({ [s.id]: segments })));
    });
    // After the claims, so cancels replayed on registration have wanters to remove.
    channel.onCancel?.(ids => {
        keyed.filter(s => !ids || ids.includes(s.id)).forEach(s => unwant(s.cacheKey, request));
        abortUnwanted();
    });
    send(cached);

    const tasks = [true, false].flatMap(visible => batchByChars(toFetch.filter(s => Boolean(s.visible) === visible))
        .map(batch => ({ batch, request, visible })));
    if (tasks.length) enqueue(tasks);
    else finished();

    await Promise.all([request.done, ...waiting]);
    channel.send({ type: 'TRANSLATION_COMPLETE' });
    if (!request.called) return;
    const failure = request.failure ?? (request.accepted ? null : 'every rewrite was rejected by validation');
    await (failure ? reportFailure(failure) : reportSuccess()).catch(err => console.error('Could not record LLM status:', err));
}

const initializeNewWord = word => {
    const entry = { native: word.native, ...(word.ruby ? { ruby: word.ruby } : {}), viewCount: 0 };
    if (word.ruby) {
        entry.kanjiViewCounts = Object.fromEntries([...word.native].filter(isKanji).map(k => [k, 0]));
    }
    return entry;
};

const parseNewWords = text => {
    const body = text.match(/<json>(.*?)<\/json>/s)?.[1] ?? text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    const data = JSON.parse(body);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid suggestion format');
    return data;
};

/** @returns {Promise<{newWords: object, error?: string}>} */
export async function handleRequestNewWords({ currentWords = [], language }) {
    try {
        const settings = await loadLlmSettings();
        const model = settings.suggestionModel || settings.llmModel;
        if (!llmConfigured({ ...settings, llmModel: model })) {
            return { newWords: {}, error: 'No API key or model configured' };
        }

        const prompt = buildNewWordsPrompt(currentWords, language);
        const limit = await reserveTokens(
            { ...settings, llmModel: model },
            estimateTokens(prompt.length + NEW_WORDS_SYSTEM_PROMPT.length),
            estimateTokens(prompt.length / 2)
        );
        if (!limit.allowed) return { newWords: {}, error: limit.reason };

        let text;
        try {
            text = await callLlm({ ...settings, llmModel: model }, { system: NEW_WORDS_SYSTEM_PROMPT, prompt });
        } finally {
            limit.release();
        }
        const existing = new Set(currentWords.map(w => w.en.toLowerCase()));
        const newWords = Object.fromEntries(
            Object.entries(parseNewWords(text))
                .filter(([en, w]) => !existing.has(en.toLowerCase()) && typeof w?.native === 'string' && w.native)
                .map(([en, w]) => [en, initializeNewWord(w)])
        );
        return { newWords };
    } catch (err) {
        console.error('REQUEST_NEW_WORDS failed:', err);
        return { newWords: {}, error: err.message };
    }
}
