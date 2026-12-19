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
    hasWaiters,
    settlePending,
    loadCache,
} from '../lib/translationCache.js';

const BATCH_CHARS = 1000;
const MAX_PARALLEL = 3;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 100;

/** OpenWebUI usually runs locally without a key; every provider needs a model. */
export const llmConfigured = settings =>
    Boolean(settings.llmModel) && Boolean(settings.apiKey || settings.llmProvider === 'openwebui');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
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

// Across all tabs: each request runs its own batches, and feeds can start many requests.
let active = 0;
const slotWaiters = [];
const withSlot = async fn => {
    while (active >= MAX_PARALLEL) await new Promise(resolve => slotWaiters.push(resolve));
    active++;
    try {
        return await fn();
    } finally {
        active--;
        slotWaiters.shift()?.();
    }
};

class NonRetryableError extends Error {}

const rewriteBatch = async (batch, { vocab, lang, level, settings }) => {
    const system = rewriteSystemPrompt(level);
    const prompt = buildRewritePrompt(batch, vocab, lang);
    const limit = await reserveTokens(
        settings.llmModel,
        estimateTokens(system.length + prompt.length),
        estimateTokens(prompt.length * 2)
    );
    if (!limit.allowed) throw new NonRetryableError(limit.reason);
    try {
        return parseRewrites(await callLlm(settings, { system, prompt, schema: REWRITE_SCHEMA }), batch, level, vocab, lang);
    } finally {
        limit.release();
    }
};

// A stalled server would hold a slot for every retry.
const retryable = err => !(err instanceof NonRetryableError) && err?.name !== 'TimeoutError';

const rewriteWithRetries = async (batch, context) => {
    for (let attempt = 1; ; attempt++) {
        try {
            return await rewriteBatch(batch, context);
        } catch (err) {
            if (!retryable(err) || attempt >= MAX_RETRIES) throw err;
            await sleep(RETRY_DELAY_MS * 2 ** attempt);
        }
    }
};

/**
 * Streams {type: 'PARTIAL_RESULT', rewrites: {id: segments | null}} then
 * {type: 'TRANSLATION_COMPLETE'}. null means "replace locally".
 * @param {{send: (msg) => void, isOpen: () => boolean}} channel
 */
export async function handleRewrite({ sentences, vocab, lang, grammarLevel }, channel) {
    const level = effectiveGrammarLevel(grammarLevel);
    const send = rewrites => Object.keys(rewrites).length && channel.send({ type: 'PARTIAL_RESULT', rewrites });
    const settings = await loadLlmSettings();

    if (!llmConfigured(settings)) {
        send(Object.fromEntries(sentences.map(s => [s.id, null])));
        channel.send({ type: 'TRANSLATION_COMPLETE' });
        return;
    }

    await loadCache();
    const keyed = sentences.map(s => ({ ...s, cacheKey: rewriteKey(s.text, s.candidates, level, vocab) }));
    const cached = {};
    const waiting = [];
    const toFetch = [];
    keyed.forEach(s => {
        const hit = getRewrite(s.cacheKey);
        if (hit) cached[s.id] = hit;
        else if (claimPending(s.cacheKey)) toFetch.push(s);
        else waiting.push(getPending(s.cacheKey).then(segments => send({ [s.id]: segments })));
    });
    send(cached);

    const context = { vocab, lang, level, settings };
    let called = false;
    let accepted = 0;
    let failure = null;
    const fetching = Promise.all(batchByChars(toFetch).map(batch => withSlot(async () => {
        const rewrites = {};
        try {
            if (!channel.isOpen() && !batch.some(s => hasWaiters(s.cacheKey))) return;
            called = true;
            const parsed = await rewriteWithRetries(batch, context);
            if (!parsed) failure = 'the reply was not the requested JSON';
            batch.forEach(s => {
                const segments = parsed?.[s.id];
                if (segments) {
                    setRewrite(s.cacheKey, segments);
                    accepted++;
                }
                rewrites[s.id] = segments ?? null;
            });
        } catch (err) {
            console.error('Rewrite batch failed, using local replacement:', err);
            failure = err.message;
        } finally {
            batch.forEach(s => {
                settlePending(s.cacheKey, null);
                rewrites[s.id] = rewrites[s.id] ?? null;
            });
            send(rewrites);
        }
    })));

    await Promise.all([fetching, ...waiting]);
    channel.send({ type: 'TRANSLATION_COMPLETE' });
    if (!called) return;
    failure ??= accepted ? null : 'every rewrite was rejected by validation';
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
            model,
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
