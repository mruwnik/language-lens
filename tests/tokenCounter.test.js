import { reserveTokens, spendingLimits, getDateKey } from '../src/lib/tokenCounter.js';

let store;
const today = getDateKey();

beforeEach(() => {
    store = {};
    browser.storage.local.get.mockImplementation(async keys =>
        Object.fromEntries([keys].flat().filter(k => k in store).map(k => [k, store[k]])));
    browser.storage.local.set.mockImplementation(async updates => { Object.assign(store, updates); });
});

const haiku = { llmProvider: 'anthropic', llmModel: 'claude-haiku-5-5' };

test('the dollar cap counts spend across all models plus calls in flight', async () => {
    store = {
        dailyCostLimit: 1,
        tokenCounts: {
            'claude-haiku-5-5': { input: { [today]: 1e6 }, output: { [today]: 0 } }, // $0.10
            'claude-opus-5-5': { input: { [today]: 0 }, output: { [today]: 40e3 } }, // $0.80
        },
    };
    const first = await reserveTokens(haiku, 0, 100e3); // $0.05
    expect(first.allowed).toBe(true);
    const second = await reserveTokens(haiku, 0, 200e3); // $0.10 more would make $1.05
    expect(second).toMatchObject({ allowed: false });
    expect(second.reason).toMatch(/\$1/);
    first.release();
    expect((await reserveTokens(haiku, 0, 200e3)).allowed).toBe(true);
});

test('caps default to $1 a day and $10 a month', async () => {
    store = { tokenCounts: { 'claude-haiku-5-5': { input: {}, output: { [today]: 1.9e6 } } } }; // $0.95
    expect((await reserveTokens(haiku, 0, 200e3)).allowed).toBe(false);
    expect((await spendingLimits(haiku)).map(l => [l.name, l.unit, l.limit])).toEqual([['Daily', 'usd', 1], ['Monthly', 'usd', 10]]);
});

test('an empty cap means no limit', async () => {
    store = { dailyCostLimit: 0, monthlyCostLimit: 0, tokenCounts: { 'claude-haiku-5-5': { input: {}, output: { [today]: 1e9 } } } };
    expect((await reserveTokens(haiku, 0, 200e3)).allowed).toBe(true);
});

test('models without a price are bounded by the token limit, which counts only unpriced usage', async () => {
    const gpt = { llmProvider: 'openai', llmModel: 'gpt-x' };
    store = {
        dailyUnpricedTokenLimit: 1000,
        tokenCounts: {
            'gpt-x': { provider: 'openai', input: { [today]: 600 }, output: { [today]: 300 } },
            'claude-haiku-5-5': { input: { [today]: 5e6 }, output: {} },
        },
    };
    expect((await reserveTokens(gpt, 50, 50)).allowed).toBe(true);
    expect((await reserveTokens(gpt, 50, 50)).allowed).toBe(false);
    expect((await spendingLimits(gpt)).map(l => [l.name, l.unit, l.used, l.limit])).toEqual([['Daily', 'tokens', 900, 1000], ['Monthly', 'tokens', 900, 20e6]]);
});

test('models without a price are capped by default; 0 turns a cap off', async () => {
    const gpt = { llmProvider: 'openai', llmModel: 'gpt-x' };
    store = { tokenCounts: { 'gpt-x': { provider: 'openai', input: { [today]: 2e6 }, output: {} } } };
    expect((await reserveTokens(gpt, 50, 50)).allowed).toBe(false);
    store.dailyUnpricedTokenLimit = 0;
    expect((await reserveTokens(gpt, 50, 50)).allowed).toBe(true);
});

test('OpenWebUI is free, so nothing limits it', async () => {
    store = { dailyCostLimit: 0.01, dailyUnpricedTokenLimit: 1, tokenCounts: {} };
    expect(await spendingLimits({ llmProvider: 'openwebui', llmModel: 'llama3' })).toEqual([]);
    expect((await reserveTokens({ llmProvider: 'openwebui', llmModel: 'llama3' }, 1e6, 1e6)).allowed).toBe(true);
});
