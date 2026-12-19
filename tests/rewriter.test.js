import { jest } from '@jest/globals';

jest.mock('../src/lib/settings.js', () => ({ loadLlmSettings: jest.fn() }));
jest.mock('../src/lib/llmProviders.js', () => ({
    ...jest.requireActual('../src/lib/llmProviders.js'),
    callLlm: jest.fn(),
}));

const { loadLlmSettings } = require('../src/lib/settings.js');
const { callLlm } = require('../src/lib/llmProviders.js');
const { handleRewrite, handleRequestNewWords } = require('../src/background/rewriter.js');

const vocab = { eat: { native: '食べる', ruby: 'たべる' }, cat: { native: '猫', ruby: 'ねこ' } };
let n = 0;
// Unique text per test so the module-level cache doesn't leak between tests.
const sentence = (id, word = 'eat') => {
    const text = `I ${word} things ${++n}.`;
    return { id, text, candidates: [{ key: word, start: 2, end: 2 + word.length, surface: word }] };
};
const rewriteOf = s => ({
    id: s.id,
    segments: [{ t: 'I ' }, { w: s.candidates[0].key, native: '食べる', reading: 'たべる' }, { t: s.text.slice(s.candidates[0].end) }],
});

const run = async payload => {
    const messages = [];
    const channel = { send: msg => { messages.push(msg); return true; }, isOpen: () => true };
    await handleRewrite({ vocab, lang: 'ja', grammarLevel: 0, ...payload }, channel);
    const rewrites = Object.assign({}, ...messages.filter(m => m.type === 'PARTIAL_RESULT').map(m => m.rewrites));
    return { messages, rewrites };
};

beforeEach(() => {
    browser.action = { setBadgeText: jest.fn(), setBadgeBackgroundColor: jest.fn() };
    browser.storage.local.get.mockResolvedValue({});
    browser.storage.local.set.mockResolvedValue();
    loadLlmSettings.mockResolvedValue({ llmProvider: 'anthropic', llmModel: 'claude-haiku-5-5', apiKey: 'k' });
    callLlm.mockReset();
});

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
    expect((await run({ sentences: [s] })).rewrites.s1).toEqual(rewriteOf(s).segments);
});

test('valid rewrites are streamed and cached; omitted sentences fall back', async () => {
    const a = sentence('s1');
    const b = sentence('s2');
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(a)] }));

    const first = await run({ sentences: [a, b] });
    expect(first.rewrites.s1).toEqual(rewriteOf(a).segments);
    expect(first.rewrites.s2).toBeNull();
    expect(first.messages.at(-1)).toEqual({ type: 'TRANSLATION_COMPLETE' });
    expect(callLlm).toHaveBeenCalledTimes(1);

    callLlm.mockResolvedValue('{"sentences": []}');
    const second = await run({ sentences: [{ ...a, id: 'x' }] });
    expect(second.rewrites.x).toEqual(rewriteOf(a).segments);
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
    callLlm.mockRejectedValue(new Error('anthropic API error 500: overloaded'));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const [a, b] = await Promise.all([run({ sentences: [s] }), run({ sentences: [{ ...s, id: 'other' }] })]);
    expect(a.rewrites).toEqual({ s1: null });
    expect(b.rewrites).toEqual({ other: null });
    expect(callLlm).toHaveBeenCalledTimes(3);
    expect(a.messages.at(-1)).toEqual({ type: 'TRANSLATION_COMPLETE' });

    // Failures are not cached.
    callLlm.mockResolvedValue(JSON.stringify({ sentences: [rewriteOf(s)] }));
    expect((await run({ sentences: [s] })).rewrites.s1).toEqual(rewriteOf(s).segments);
});

test('failures are stored and badged until the next success', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    callLlm.mockRejectedValue(new Error('anthropic API error 404: model not found'));
    await run({ sentences: [sentence('s1')] });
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

test('stops calling the provider once the port is closed', async () => {
    const s = sentence('s1');
    const channel = { send: jest.fn(() => false), isOpen: () => false };
    await handleRewrite({ sentences: [s], vocab, lang: 'ja', grammarLevel: 0 }, channel);
    expect(callLlm).not.toHaveBeenCalled();
});

test('a batch whose owner left still runs for other tabs waiting on it', async () => {
    let open;
    const gate = new Promise(resolve => { open = resolve; });
    callLlm.mockImplementation(async (_, { prompt }) => {
        await gate;
        const id = prompt.match(/^(\w+): I /m)[1];
        return id === 's1' ? JSON.stringify({ sentences: [rewriteOf(s)] }) : '{"sentences": []}';
    });
    const s = sentence('s1');
    // Every slot is busy, so the closed tab's batch is still queued when the other tab asks.
    const busy = ['b1', 'b2', 'b3'].map(id => run({ sentences: [sentence(id)] }));
    let closedTab = true;
    const owner = handleRewrite({ sentences: [s], vocab, lang: 'ja', grammarLevel: 0 },
        { send: () => !closedTab, isOpen: () => !closedTab });
    const other = run({ sentences: [{ ...s, id: 'other' }] });
    open();
    await Promise.all([...busy, owner]);
    expect((await other).rewrites.other).toEqual(rewriteOf(s).segments);
});

test('LLM calls are limited globally, not per request', async () => {
    let active = 0;
    let peak = 0;
    callLlm.mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        return '{"sentences": []}';
    });
    const long = id => ({ ...sentence(id), text: `I eat ${'x'.repeat(990)} ${++n}.` });
    await Promise.all([1, 2, 3].map(r => run({ sentences: [long(`a${r}`), long(`b${r}`)] })));
    expect(callLlm).toHaveBeenCalledTimes(6);
    expect(peak).toBe(3);
});

test('concurrent requests cannot together overshoot the token limit', async () => {
    loadLlmSettings.mockResolvedValue({ llmProvider: 'anthropic', llmModel: 'claude-haiku-5-5', apiKey: 'k', dailyTokenLimit: 800 });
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

test('timeouts are not retried', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    callLlm.mockRejectedValue(timeout);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await run({ sentences: [sentence('s1')] })).rewrites).toEqual({ s1: null });
    expect(callLlm).toHaveBeenCalledTimes(1);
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
