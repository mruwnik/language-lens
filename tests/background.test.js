import { jest } from '@jest/globals';

let mockRepairs = 0;
let mockMigrations = 0;
const mockCancelled = [];
jest.mock('../src/lib/settings.js', () => ({
    loadLlmSettings: jest.fn(),
    repairSavedModels: jest.fn(async () => { mockRepairs++; }),
    migrateSiteSettings: jest.fn(async () => { mockMigrations++; }),
}));
jest.mock('../src/background/sites.js', () => ({
    handleSiteMessage: jest.fn((request, sender) => (request.type === 'SITE_DECISION' ? Promise.resolve({ ok: true, from: sender.url }) : undefined)),
}));
jest.mock('../src/background/rewriter.js', () => ({
    handleRewrite: jest.fn(async (payload, channel) => {
        channel.onCancel(ids => mockCancelled.push(ids ?? 'all'));
        channel.send({ type: 'TRANSLATION_COMPLETE' });
    }),
    handleRequestNewWords: jest.fn(async () => ({ newWords: { dog: { native: '犬' } } })),
    llmConfigured: s => Boolean(s.llmModel && s.apiKey),
}));

const listeners = {};
// Outlives the clearAllMocks before each test, which would hide calls made at start.
const badges = [];
const alarms = [];
const addListener = name => jest.fn(fn => { listeners[name] = fn; });

global.browser = {
    // A failure stored before this start.
    storage: { local: { get: jest.fn(async key => (key === 'llmStatus' ? { llmStatus: { error: 'x', at: 1 } } : {})), set: jest.fn() } },
    runtime: { id: 'ext', getURL: path => `moz-extension://ext/${path}`, onMessage: { addListener: addListener('message') }, onConnect: { addListener: addListener('connect') }, onStartup: { addListener: addListener('startup') } },
    alarms: { onAlarm: { addListener: addListener('alarm') }, get: async () => undefined, create: (...args) => alarms.push(args) },
    action: { setIcon: jest.fn(), setTitle: jest.fn(), setBadgeText: jest.fn(async badge => { badges.push(badge); }), setBadgeBackgroundColor: jest.fn() },
};

const { loadLlmSettings } = require('../src/lib/settings.js');
loadLlmSettings.mockResolvedValue({ llmProvider: 'anthropic', llmModel: 'claude-haiku-5-5', apiKey: 'k', dailyCostLimit: 1 });
require('../src/background/background.js');

const POPUP = { id: 'ext', url: 'moz-extension://ext/popup.html' };
const PAGE = { id: 'ext', url: 'https://page.example/x', tab: { id: 3 } };
const sendMessage = (message, sender = POPUP) => new Promise(resolve => {
    expect(listeners.message(message, sender, resolve)).toBe(true);
});

test('a stored LLM failure shows the badge on start', async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(badges).toEqual([{ text: '!' }]);
});

test('sync is scheduled on start and answers messages, off until enabled', async () => {
    expect(alarms).toEqual([['lens-sync', { periodInMinutes: 15 }]]);
    expect(listeners.alarm).toBeDefined();
    expect(listeners.startup).toBeDefined();
    await expect(sendMessage({ type: 'SYNC_NOW' })).resolves.toEqual({ state: 'off' });
});

test('saved models are repaired on start and when settings change', async () => {
    expect(mockRepairs).toBe(1);
    await sendMessage({ type: 'SETTINGS_UPDATED' });
    expect(mockRepairs).toBe(2);
});

test('one-shot messages get a response through runtime.onMessage', async () => {
    await expect(sendMessage({ type: 'REQUEST_NEW_WORDS', payload: { currentWords: [], language: 'ja' } }))
        .resolves.toEqual({ newWords: { dog: { native: '犬' } } });
    await expect(sendMessage({ type: 'SETTINGS_UPDATED' })).resolves.toEqual({});
});

test('vocabulary writes go through the background', async () => {
    browser.storage.local.get.mockResolvedValue({});
    const { data } = await sendMessage({ type: 'UPDATE_VOCAB', lang: 'xx', update: { words: { cat: { native: 'c' } } } });
    expect(data.words.cat).toMatchObject({ native: 'c', item: 'c' });
    const [written] = browser.storage.local.set.mock.calls[0];
    expect(written.xx.items.c).toMatchObject({ keys: ['cat'] });
    expect(written['state:xx:c']).toMatchObject({ viewCount: 0 });
});

test('icon state reads spend across all models against the dollar cap', async () => {
    const today = new Date().toISOString().split('T')[0];
    browser.storage.local.get.mockResolvedValue({ tokenCounts: {
        'claude-haiku-5-5': { input: { [today]: 1e6 }, output: { [today]: 0 } },
        'claude-opus-5-5': { input: {}, output: { [today]: 40e3 } },
    } });
    await sendMessage({ type: 'SETTINGS_UPDATED' });
    expect(browser.action.setTitle).toHaveBeenLastCalledWith({ title: 'Approaching daily spending cap (90%)' });
});

test('pages may only record what they showed; everything else needs an extension page', async () => {
    const { handleRequestNewWords } = require('../src/background/rewriter.js');
    browser.storage.local.get.mockResolvedValue({});
    for (const message of [
        { type: 'SYNC_LOGIN', server: 'https://evil.example' }, { type: 'SYNC_LOGOUT' }, { type: 'SYNC_NOW' },
        { type: 'UPDATE_VOCAB', lang: 'ja', update: {} }, { type: 'REQUEST_NEW_WORDS', payload: {} }, { type: 'SETTINGS_UPDATED' },
    ]) {
        await expect(sendMessage(message, PAGE)).resolves.toEqual({ error: expect.stringMatching(/not allowed/) });
    }
    expect(handleRequestNewWords).not.toHaveBeenCalled();
    expect(browser.storage.local.set).not.toHaveBeenCalled();
    // Firefox for Android opens the popup in a tab.
    await expect(sendMessage({ type: 'SYNC_NOW' }, { ...POPUP, tab: { id: 4 } })).resolves.toEqual({ state: 'off' });
    await expect(sendMessage({ type: 'REVIEW_SLOT', now: 0 }, PAGE)).resolves.toEqual({ ok: expect.any(Boolean) });
});

test('a language must look like a language code, and page messages are bounded', async () => {
    browser.storage.local.get.mockResolvedValue({});
    for (const lang of ['syncAuth', 'anthropicApiKey', '__proto__', 'ja:x', undefined]) {
        await expect(sendMessage({ type: 'RECORD_EVENTS', lang, events: [] }, PAGE)).resolves.toEqual({ error: expect.stringMatching(/language/) });
        await expect(sendMessage({ type: 'UPDATE_VOCAB', lang, update: {} })).resolves.toEqual({ error: expect.stringMatching(/language/) });
    }
    await expect(sendMessage({ type: 'LEARN_READING', item: '猫', reading: 'ねこ' }, PAGE)).resolves.toEqual({ error: expect.stringMatching(/language/) });
    const huge = { type: 'MARK_BAD_REWRITE', lang: 'ja', item: '猫', sentence: 'x'.repeat(2e6) };
    await expect(sendMessage(huge, PAGE)).resolves.toEqual({ error: expect.stringMatching(/too large/) });
    expect(browser.storage.local.set).not.toHaveBeenCalled();
});

test('a page answers the site question; the answer goes with its sender, and the site settings migrate at start', async () => {
    await expect(sendMessage({ type: 'SITE_DECISION', decision: 'yes' }, PAGE)).resolves.toEqual({ ok: true, from: PAGE.url });
    expect(mockMigrations).toBe(1);
});

test('rewrite requests are checked like messages', async () => {
    const { handleRewrite } = require('../src/background/rewriter.js');
    const posted = [];
    const port = {
        sender: PAGE,
        postMessage: msg => posted.push(msg),
        onMessage: { addListener: fn => { port.receive = fn; } },
        onDisconnect: { addListener: fn => { port.disconnected = fn; } },
    };
    listeners.connect(port);
    port.receive({ type: 'REWRITE', payload: { sentences: [], lang: 'syncAuth' } });
    port.receive({ type: 'REWRITE', payload: { sentences: 'no', lang: 'ja' } });
    port.receive({ type: 'CANCEL', ids: 'all of them' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(handleRewrite).not.toHaveBeenCalled();
    expect(posted).toEqual([{ type: 'TRANSLATION_COMPLETE' }, { type: 'TRANSLATION_COMPLETE' }]);
    port.disconnected();
});

test('rewrites stream over a port', async () => {
    const posted = [];
    const port = {
        sender: PAGE,
        postMessage: msg => posted.push(msg),
        onMessage: { addListener: fn => { port.receive = fn; } },
        onDisconnect: { addListener: fn => { port.disconnected = fn; } },
    };
    listeners.connect(port);
    port.receive({ type: 'REWRITE', payload: { sentences: [], lang: 'ja' } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posted).toEqual([{ type: 'TRANSLATION_COMPLETE' }]);

    port.receive({ type: 'CANCEL', ids: ['s1'] });
    port.disconnected();
    expect(mockCancelled).toEqual([['s1'], 'all']);
});
