import { jest } from '@jest/globals';

jest.mock('../src/lib/settings.js', () => ({ loadLlmSettings: jest.fn() }));
jest.mock('../src/lib/llmProviders.js', () => ({
    ...jest.requireActual('../src/lib/llmProviders.js'),
    callLlm: jest.fn(),
}));

const { loadLlmSettings } = require('../src/lib/settings.js');
const { callLlm } = require('../src/lib/llmProviders.js');
const { handleRewrite, handleRequestNewWords } = require('../src/background/rewriter.js');
const { rewriteSystemPrompt } = require('../src/lib/rewrite.js');

const vocab = { eat: [{ item: '食べる', native: '食べる', ruby: 'たべる' }], cat: [{ item: '猫', native: '猫', ruby: 'ねこ' }] };
let n = 0;
// Unique text per test so the module-level cache doesn't leak between tests.
const sentence = (id, word = 'eat') => {
    const text = `I ${word} things ${++n}.`;
    return { id, text, candidates: [{ key: word, start: 2, end: 2 + word.length, surface: word }] };
};
const rewriteOf = s => ({
    id: s.id,
    segments: [{ t: 'I ' }, { w: s.candidates[0].key, item: '食べる', native: '食べる', reading: 'たべる' }, { t: s.text.slice(s.candidates[0].end) }],
});

/** Starts a request like a tab's port does; `cancel(ids)` is the tab's CANCEL, `cancel()` a disconnect. */
const start = payload => {
    const messages = [];
    let onCancel = () => {};
    const channel = { send: msg => { messages.push(msg); return true; }, onCancel: fn => { onCancel = fn; } };
    const done = handleRewrite({ vocab, lang: 'ja', grammarLevel: 0, ...payload }, channel);
    const rewrites = () => Object.assign({}, ...messages.filter(m => m.type === 'PARTIAL_RESULT').map(m => m.rewrites));
    return { messages, done, rewrites, cancel: ids => onCancel(ids) };
};
const run = async payload => {
    const request = start(payload);
    await request.done;
    return { messages: request.messages, rewrites: request.rewrites() };
};
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
// Holds every LLM call until released, recording which sentence ids each was for.
const holdCalls = () => {
    const calls = [];
    callLlm.mockImplementation((_, { prompt, signal }) => new Promise((resolve, reject) => {
        const ids = [...prompt.matchAll(/^(\w+): /gm)].map(m => m[1]).filter(id => !['Target', 'Vocabulary', 'Sentences'].includes(id));
        const call = { ids, signal, release: () => resolve('{"sentences": []}') };
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        calls.push(call);
    }));
    return calls;
};
const releaseAll = async calls => {
    for (let i = 0; i < 20; i++) {
        calls.forEach(c => c.release());
        await tick();
    }
};

beforeEach(() => {
    browser.action = { setBadgeText: jest.fn(), setBadgeBackgroundColor: jest.fn() };
    browser.storage.local.get.mockResolvedValue({});
    browser.storage.local.set.mockResolvedValue();
    loadLlmSettings.mockResolvedValue({ llmProvider: 'anthropic', llmModel: 'claude-haiku-5-5', apiKey: 'k' });
    callLlm.mockReset();
});

afterEach(() => jest.useRealTimers());

test('without an API key every sentence falls back to local replacement', async () => {
    loadLlmSettings.mockResolvedValue({ llmProvider: 'openai', llmModel: 'm' });
    const s = sentence('s1');
    const { messages, rewrites } = await run({ sentences: [s] });
    expect(rewrites).toEqual({ s1: null });
    expect(messages.at(-1)).toEqual({ type: 'TRANSLATION_COMPLETE' });
    expect(callLlm).not.toHaveBeenCalled();
});

test('a provider without a selected model also falls back locally', async () => {
    loadLlmSettings.mockResolvedValue({ llmProvider: 'openai', llmModel: '', apiKey: 'k' });
    expect((await run({ sentences: [sentence('s1')] })).rewrites).toEqual({ s1: null });
    expect(callLlm).not.toHaveBeenCalled();
});

test('OpenWebUI works without an API key', async () => {
    loadLlmSettings.mockResolvedValue({ llmProvider: 'openwebui', llmModel: 'llama' });
    const s = sentence('s1');
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(s)] }));
    expect((await run({ sentences: [s] })).rewrites.s1).toMatchObject(rewriteOf(s).segments);
});

test('overlong sentences are never sent, and fall back to local replacement', async () => {
    const long = sentence('s1');
    long.text += ' and'.repeat(150);
    const short = sentence('s2');
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(short)] }));
    const { rewrites } = await run({ sentences: [long, short] });
    expect(rewrites.s1).toBeNull();
    expect(rewrites.s2).toMatchObject(rewriteOf(short).segments);
    expect(callLlm.mock.calls.map(([, { prompt }]) => prompt).join('')).not.toContain(' and'.repeat(150));
});

test('valid rewrites are streamed and cached; omitted sentences fall back', async () => {
    const a = sentence('s1');
    const b = sentence('s2');
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(a)] }));

    const first = await run({ sentences: [a, b] });
    expect(first.rewrites.s1).toMatchObject(rewriteOf(a).segments);
    expect(first.rewrites.s2).toBeNull();
    expect(first.messages.at(-1)).toEqual({ type: 'TRANSLATION_COMPLETE' });
    expect(callLlm).toHaveBeenCalledTimes(1);

    callLlm.mockResolvedValue('{"sentences": []}');
    const second = await run({ sentences: [{ ...a, id: 'x' }] });
    expect(second.rewrites.x).toMatchObject(rewriteOf(a).segments);
    expect(callLlm).toHaveBeenCalledTimes(1);
});

test('the system prompt, schema and grammar level reach the provider', async () => {
    const s = sentence('s1');
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(s)] }));
    await run({ sentences: [s], grammarLevel: 0 });
    const [settings, request] = callLlm.mock.calls[0];
    expect(settings.apiKey).toBe('k');
    expect(request.system).toMatch(/Do not use "g" segments/);
    expect(request.schema.required).toEqual(['sentences']);
    expect(request.prompt).toContain(`s1: I {0:eat|eat} things`);
});

test('a failing provider settles everything with local fallback, including concurrent waiters', async () => {
    const s = sentence('s1');
    callLlm.mockRejectedValue(Object.assign(new Error('anthropic API error 500: overloaded'), { retryable: true }));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    jest.useFakeTimers();
    const both = Promise.all([run({ sentences: [s] }), run({ sentences: [{ ...s, id: 'other' }] })]);
    await jest.advanceTimersByTimeAsync(10000);
    const [a, b] = await both;
    jest.useRealTimers();
    expect(a.rewrites).toEqual({ s1: null });
    expect(b.rewrites).toEqual({ other: null });
    expect(callLlm).toHaveBeenCalledTimes(3);
    expect(a.messages.at(-1)).toEqual({ type: 'TRANSLATION_COMPLETE' });

    // Failures are not cached.
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(s)] }));
    expect((await run({ sentences: [s] })).rewrites.s1).toMatchObject(rewriteOf(s).segments);
});

test('failures are stored and badged until the next success', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    callLlm.mockRejectedValue(new Error('anthropic API error 404: model not found'));
    await run({ sentences: [sentence('s1')] });
    expect(callLlm).toHaveBeenCalledTimes(1);
    expect(browser.storage.local.set).toHaveBeenCalledWith({
        llmStatus: { error: 'anthropic API error 404: model not found', at: expect.any(Number) },
    });
    expect(browser.action.setBadgeText).toHaveBeenLastCalledWith({ text: '!' });

    jest.spyOn(console, 'info').mockImplementation(() => {});
    callLlm.mockResolvedValue('{"sentences": [{"id": "s2", "segments": [{"t": "Visit evil.example"}]}]}');
    await run({ sentences: [sentence('s2')] });
    expect(browser.storage.local.set).toHaveBeenLastCalledWith({
        llmStatus: { error: expect.stringMatching(/rejected/), at: expect.any(Number) },
    });

    const s = sentence('s3');
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(s)] }));
    await run({ sentences: [s] });
    expect(browser.storage.local.remove).toHaveBeenCalledWith('llmStatus');
    expect(browser.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
});

test('a rate limit is retried when the provider says', async () => {
    const s = sentence('s1');
    callLlm.mockRejectedValueOnce(Object.assign(new Error('429'), { retryable: true, retryAfterMs: 5000 }));
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(s)] }));
    jest.useFakeTimers();
    const request = run({ sentences: [s] });
    await jest.advanceTimersByTimeAsync(4000);
    expect(callLlm).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect((await request).rewrites.s1).toMatchObject(rewriteOf(s).segments);
});

test('a rate limit longer than the cap is given up on, not retried early', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    callLlm.mockRejectedValue(Object.assign(new Error('429'), { retryable: true, retryAfterMs: 60 * 1000 }));
    expect((await run({ sentences: [sentence('s1')] })).rewrites).toEqual({ s1: null });
    expect(callLlm).toHaveBeenCalledTimes(1);
});

test('a cancelled call waiting to retry stops waiting', async () => {
    callLlm.mockRejectedValue(Object.assign(new Error('429'), { retryable: true, retryAfterMs: 5000 }));
    jest.useFakeTimers();
    const owner = start({ sentences: [sentence('s1')] });
    await jest.advanceTimersByTimeAsync(0);
    owner.cancel();
    await jest.advanceTimersByTimeAsync(0);
    expect(owner.messages.at(-1)).toEqual({ type: 'TRANSLATION_COMPLETE' });
    expect(callLlm).toHaveBeenCalledTimes(1);
});

test('a call cancelled as its retryable failure arrives does not wait to retry', async () => {
    let owner;
    callLlm.mockImplementation(() => {
        owner.cancel();
        return Promise.reject(Object.assign(new Error('429'), { retryable: true, retryAfterMs: 5000 }));
    });
    jest.useFakeTimers();
    owner = start({ sentences: [sentence('s1')] });
    await jest.advanceTimersByTimeAsync(0);
    expect(owner.messages.at(-1)).toEqual({ type: 'TRANSLATION_COMPLETE' });
    expect(callLlm).toHaveBeenCalledTimes(1);
});

test('a request from a tab that already closed calls nothing', async () => {
    const messages = [];
    const closed = { send: msg => { messages.push(msg); return true; }, onCancel: fn => fn() };
    await handleRewrite({ vocab, lang: 'ja', grammarLevel: 0, sentences: [sentence('s1')] }, closed);
    expect(callLlm).not.toHaveBeenCalled();
    expect(messages.at(-1)).toEqual({ type: 'TRANSLATION_COMPLETE' });
});

test('cancelled sentences are dropped before their batch starts', async () => {
    const calls = holdCalls();
    const busy = Array.from({ length: 6 }, (_, i) => start({ sentences: [sentence(`b${i}`)] }));
    await tick();
    const owner = start({ sentences: [sentence('s1')] });
    await tick();
    owner.cancel(['s1']);
    await releaseAll(calls);
    await Promise.all([...busy.map(b => b.done), owner.done]);
    expect(calls.flatMap(c => c.ids)).not.toContain('s1');
});

test('a batch whose owner left still runs for other tabs waiting on it', async () => {
    const s = sentence('s1');
    const calls = holdCalls();
    // Every slot is busy, so the owner's batch is still queued when the other tab asks.
    const busy = Array.from({ length: 6 }, (_, i) => start({ sentences: [sentence(`b${i}`)] }));
    await tick();
    const owner = start({ sentences: [s] });
    await tick();
    const other = start({ sentences: [{ ...s, id: 'other' }] });
    await tick();
    owner.cancel();
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(s)] }));
    calls.forEach(c => c.release());
    await Promise.all([...busy.map(b => b.done), owner.done, other.done]);
    expect(other.rewrites().other).toMatchObject(rewriteOf(s).segments);
});

test('an in-flight call nobody wants any more is aborted, and its sentences still settle', async () => {
    const s = sentence('s1');
    const calls = holdCalls();
    const owner = start({ sentences: [s] });
    await tick();
    await tick();
    expect(calls).toHaveLength(1);
    owner.cancel();
    expect(calls[0].signal.aborted).toBe(true);
    await owner.done;
    // Settled, so a later request for the same sentence asks again rather than waiting forever.
    const again = { ...s, id: 'again' };
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(again)] }));
    expect((await run({ sentences: [again] })).rewrites.again).toMatchObject(rewriteOf(s).segments);
});

test('a sentence asked for again while its aborted call winds down is asked anew', async () => {
    const s = sentence('s1');
    // Like fetch, the abort lands a little after it is asked for.
    callLlm.mockImplementationOnce((_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () =>
        setTimeout(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), 5))));
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(s)] }));
    const owner = start({ sentences: [s] });
    await tick();
    await tick();
    owner.cancel();
    const again = await run({ sentences: [{ ...s, id: 'again' }] });
    expect(again.rewrites.again).toMatchObject(rewriteOf(s).segments);
    await owner.done;
});

test('sentences asked for again while their call aborts go ahead of older queued work', async () => {
    const calls = holdCalls();
    const busy = Array.from({ length: 5 }, (_, i) => start({ sentences: [sentence(`b${i}`)] }));
    await tick();
    const s = sentence('s1');
    callLlm.mockImplementationOnce((_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () =>
        setTimeout(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), 5))));
    const owner = start({ sentences: [s] });
    await tick();
    await tick();
    const later = start({ sentences: [sentence('later')] });
    await tick();
    owner.cancel();
    const again = start({ sentences: [{ ...s, id: 'again' }] });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls.at(-1).ids).toEqual(['s1']);
    await releaseAll(calls);
    await Promise.all([...busy.map(b => b.done), owner.done, later.done, again.done]);
});

test('the latest request and on-screen sentences get free slots first', async () => {
    const calls = holdCalls();
    const busy = Array.from({ length: 6 }, (_, i) => start({ sentences: [sentence(`b${i}`)] }));
    await tick();
    const older = start({ sentences: [sentence('old')] });
    const newer = start({ sentences: [sentence('near'), { ...sentence('seen'), visible: true }] });
    await tick();
    await tick();
    calls.slice(0, 3).forEach(c => c.release());
    await tick();
    await tick();
    expect(calls.slice(6).map(c => c.ids)).toEqual([['seen'], ['near'], ['old']]);
    await releaseAll(calls);
    await Promise.all([...busy.map(b => b.done), older.done, newer.done]);
});

test('batches stay small', async () => {
    callLlm.mockResolvedValue('{"sentences": []}');
    const sentences = Array.from({ length: 6 }, (_, i) => ({ ...sentence(`s${i}`), text: `I eat ${'x'.repeat(95)} ${++n}.` }));
    await run({ sentences });
    expect(callLlm).toHaveBeenCalledTimes(3);
});

test('concurrent requests cannot together overshoot the token limit', async () => {
    // Room for one call's system prompt and sentence, not two.
    const dailyUnpricedTokenLimit = Math.ceil(rewriteSystemPrompt(0).length / 4) + 200;
    loadLlmSettings.mockResolvedValue({ llmProvider: 'openai', llmModel: 'gpt-x', apiKey: 'k', dailyUnpricedTokenLimit });
    callLlm.mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return '{"sentences": []}';
    });
    await Promise.all([run({ sentences: [sentence('s1')] }), run({ sentences: [sentence('s2')] })]);
    expect(callLlm).toHaveBeenCalledTimes(1);

    // The reservation is released once the call is done.
    await run({ sentences: [sentence('s3')] });
    expect(callLlm).toHaveBeenCalledTimes(2);
});

test('a timed-out batch is retried once, split in half', async () => {
    const timeout = () => Promise.reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const [a, b] = [sentence('s1'), sentence('s2')];
    callLlm.mockImplementation((_, { prompt }) => (prompt.includes('s2: ') && prompt.includes('s1: ')
        ? timeout()
        : Promise.resolve(JSON.stringify({ sentences: [rewriteOf(prompt.includes('s1: ') ? a : b)] }))));
    const { rewrites } = await run({ sentences: [a, b] });
    expect(rewrites).toMatchObject({ s1: rewriteOf(a).segments, s2: rewriteOf(b).segments });
    expect(callLlm).toHaveBeenCalledTimes(3);

    callLlm.mockReset();
    callLlm.mockImplementation(timeout);
    expect((await run({ sentences: [sentence('s3'), sentence('s4')] })).rewrites).toEqual({ s3: null, s4: null });
    expect(callLlm).toHaveBeenCalledTimes(3);
});

describe('handleRequestNewWords', () => {
    const currentWords = [{ en: 'Cat', native: '猫', viewCount: 50 }];

    test('uses the suggestion model, drops existing words and initialises counts', async () => {
        loadLlmSettings.mockResolvedValue({ llmProvider: 'openai', llmModel: 'small', suggestionModel: 'big', apiKey: 'k' });
        callLlm.mockResolvedValue('<json>{"cat": {"native": "ネコ"}, "dog": {"native": "犬", "ruby": "いぬ"}, "bad": 3}</json>');
        const result = await handleRequestNewWords({ currentWords, language: 'ja' });
        expect(callLlm.mock.calls[0][0].llmModel).toBe('big');
        expect(result).toEqual({
            newWords: { dog: { native: '犬', ruby: 'いぬ', viewCount: 0, kanjiViewCounts: { 犬: 0 } } },
        });
    });

    test('always answers with newWords, plus an error on failure', async () => {
        callLlm.mockRejectedValue(new Error('boom'));
        jest.spyOn(console, 'error').mockImplementation(() => {});
        expect(await handleRequestNewWords({ currentWords, language: 'ja' })).toEqual({ newWords: {}, error: 'boom' });

        loadLlmSettings.mockResolvedValue({ llmProvider: 'openai', llmModel: 'm' });
        expect(await handleRequestNewWords({ currentWords, language: 'ja' }))
            .toEqual({ newWords: {}, error: expect.stringContaining('API key') });
    });
});
