import { jest } from '@jest/globals';

// jsdom lacks it; browsers have it.
AbortSignal.timeout ??= () => new AbortController().signal;
import {
    loadLlmSettings,
    saveLlmSettings,
    getAvailableModels,
    pickDefaultModel,
    matchesUrlPattern,
    repairSavedModels,
    shouldProcessDomain,
} from '../src/lib/settings.js';

let store;

const pick = (keys) => {
    if (keys == null) return { ...store };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter(k => k in store).map(k => [k, store[k]]));
};

const jsonResponse = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

beforeEach(() => {
    store = {};
    browser.storage.local.get.mockImplementation(async keys => pick(keys));
    browser.storage.local.set.mockImplementation(async updates => { Object.assign(store, updates); });
    global.fetch = jest.fn();
});

describe('matchesUrlPattern', () => {
    // URLs come as host/path, without the scheme.
    test.each([
        ['example.com/page', 'example.com', true],
        ['example.com', 'example.com', true],
        ['www.example.com/page', 'example.com', true],
        ['netflix.com', 'x.com', false],
        ['x.com.evil.net', 'x.com', false],
        ['site.net/x.com', 'x.com', false],
        ['site.net/a.x.com', 'x.com', false],
        ['exampleXcom/page', 'example.com', false],
        ['sub.example.org/a', '*.example.org', true],
        ['evil.net/a.example.org', '*.example.org', false],
        ['example.com/blog/post', 'example.com/blog/*', true],
        ['example.com/blog/post', 'example.com/blog', true],
        ['example.com/shop', 'example.com/blog/*', false],
        ['example.com/blog/post', '/blog', true],
        ['example.com/a+b', 'example.com/a+b', true],
        ['example.com/aab', 'example.com/a+b', false],
        ['example.com/q?x=1', 'example.com/q?x=1', true],
        ['example.com/[x]', 'example.com/[x]', true],
        ['example.com/x', '[', false],
        ['example.com/(a|b)', 'example.com/(a|b)', true],
        ['example.com/a', 'example.com/(a|b)', false],
        // As pasted from the address bar.
        ['netflix.com/browse', 'x.com/', false],
        ['x.com', 'x.com/', true],
        ['www.x.com/home', 'https://X.com/', true],
        ['x.com', 'X.com', true],
        ['example.com/blog/post', 'https://example.com/blog/', true],
    ])('%s vs %s => %s', (url, pattern, expected) => {
        expect(matchesUrlPattern(url, pattern)).toBe(expected);
    });
});

describe('loadLlmSettings', () => {
    test('defaults', async () => {
        const settings = await loadLlmSettings();
        expect(settings).toMatchObject({
            llmProvider: 'openai',
            baseUrl: 'http://localhost:5000',
            dailyCostLimit: 1,
            monthlyCostLimit: 10,
            dailyUnpricedTokenLimit: 0,
            monthlyUnpricedTokenLimit: 0,
            domainMode: 'blacklist',
            domainList: [],
            skipSensitiveDomains: true,
        });
    });

    test('anthropic defaults to claude-haiku-5-5 and suggestion model falls back to it', async () => {
        store = { llmProvider: 'anthropic', anthropicApiKey: 'k' };
        expect(await loadLlmSettings()).toMatchObject({
            llmModel: 'claude-haiku-5-5',
            suggestionModel: 'claude-haiku-5-5',
            apiKey: 'k',
        });
    });

    test('returns stored values, including the openwebui key and base URL', async () => {
        store = {
            llmProvider: 'openwebui',
            llmModel: 'llama',
            suggestionModel: 'big-llama',
            openwebuiApiKey: 'ow',
            openwebuiBaseUrl: 'https://llm.example.com',
        };
        expect(await loadLlmSettings()).toMatchObject({
            llmModel: 'llama',
            suggestionModel: 'big-llama',
            apiKey: 'ow',
            baseUrl: 'https://llm.example.com',
        });
    });
});

describe('saveLlmSettings', () => {
    test('writes only the given fields', async () => {
        store = { llmProvider: 'openai', domainList: ['a.com'] };
        await saveLlmSettings({ llmModel: 'm' });
        expect(store).toEqual({ llmProvider: 'openai', domainList: ['a.com'], llmModel: 'm' });
    });

    test('stores the API key under the provider and the base URL under openwebui', async () => {
        await saveLlmSettings({ llmProvider: 'anthropic', apiKey: 'sk', baseUrl: 'http://h:1' });
        expect(store).toEqual({ llmProvider: 'anthropic', anthropicApiKey: 'sk', openwebuiBaseUrl: 'http://h:1' });
    });

    test('an empty API key clears it', async () => {
        store = { openaiApiKey: 'old' };
        await saveLlmSettings({ llmProvider: 'openai', apiKey: '' });
        expect(store.openaiApiKey).toBe('');
    });
});

describe('pickDefaultModel', () => {
    test.each([
        ['anthropic', ['claude-opus-5-5', 'claude-haiku-5-5'], 'claude-haiku-5-5'],
        ['anthropic', ['claude-opus-5-5', 'claude-haiku-4-5'], 'claude-haiku-4-5'],
        ['openai', ['gpt-big', 'gpt-small-mini'], 'gpt-small-mini'],
        ['google', ['gemini-x-pro', 'gemini-x-flash-lite', 'gemini-x-flash'], 'gemini-x-flash'],
        ['openwebui', ['llama', 'qwen'], 'llama'],
        ['openai', [], undefined],
    ])('%s %p => %p', (provider, models, expected) => {
        expect(pickDefaultModel(provider, models)).toBe(expected);
    });
});

describe('getAvailableModels', () => {
    test('without a key returns the static list and does not fetch', async () => {
        const result = await getAvailableModels('anthropic', {});
        expect(result.models).toContain('claude-haiku-5-5');
        expect(result.live).toBe(false);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('anthropic follows pagination and sends the browser headers', async () => {
        fetch
            .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'a' }], has_more: true, last_id: 'a' }))
            .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'b' }], has_more: false, last_id: 'b' }));

        const result = await getAvailableModels('anthropic', { apiKey: 'sk' });

        expect(result).toEqual({ models: ['a', 'b'], live: true });
        const [firstUrl, init] = fetch.mock.calls[0];
        expect(firstUrl.toString()).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models/);
        expect(init.headers).toEqual({
            'x-api-key': 'sk',
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
        });
        expect(new URL(fetch.mock.calls[1][0].toString()).searchParams.get('after_id')).toBe('a');
    });

    test('openai keeps chat models, newest first, without dated snapshots', async () => {
        fetch.mockResolvedValueOnce(jsonResponse({
            data: [
                { id: 'gpt-old', created: 1 },
                { id: 'gpt-new-mini', created: 3 },
                { id: 'gpt-new-mini-2026-01-01', created: 3 },
                { id: 'gpt-realtime', created: 4 },
                { id: 'text-embedding-3-small', created: 5 },
                { id: 'whisper-1', created: 5 },
                { id: 'o9', created: 2 },
            ],
        }));
        const { models } = await getAvailableModels('openai', { apiKey: 'sk' });
        expect(models).toEqual(['gpt-new-mini', 'o9', 'gpt-old']);
        expect(fetch.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer sk' });
    });

    test('google keeps generateContent models, strips the prefix and pages', async () => {
        fetch
            .mockResolvedValueOnce(jsonResponse({
                models: [
                    { name: 'models/gemini-a', supportedGenerationMethods: ['generateContent'] },
                    { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
                ],
                nextPageToken: 'p2',
            }))
            .mockResolvedValueOnce(jsonResponse({
                models: [{ name: 'models/gemini-b', supportedGenerationMethods: ['generateContent'] }],
            }));
        const { models } = await getAvailableModels('google', { apiKey: 'g' });
        expect(models).toEqual(['gemini-b', 'gemini-a']);
        const firstUrl = fetch.mock.calls[0][0].toString();
        expect(firstUrl).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models/);
        expect(fetch.mock.calls[0][1].headers).toEqual({ 'x-goog-api-key': 'g' });
        expect(new URL(fetch.mock.calls[1][0].toString()).searchParams.get('pageToken')).toBe('p2');
    });

    test('openwebui uses the base URL and needs no key', async () => {
        fetch.mockResolvedValueOnce(jsonResponse({ data: [{ id: 'llama' }] }));
        const { models } = await getAvailableModels('openwebui', { baseUrl: 'https://llm.example.com' });
        expect(models).toEqual(['llama']);
        expect(fetch.mock.calls[0][0].toString()).toBe('https://llm.example.com/v1/models');
    });

    test('uses a fresh cache, refetches when forced or the base URL changes', async () => {
        fetch.mockResolvedValue(jsonResponse({ data: [{ id: 'llama' }] }));
        await getAvailableModels('openwebui', { baseUrl: 'http://a' });
        await getAvailableModels('openwebui', { baseUrl: 'http://a' });
        expect(fetch).toHaveBeenCalledTimes(1);
        await getAvailableModels('openwebui', { baseUrl: 'http://a', force: true });
        expect(fetch).toHaveBeenCalledTimes(2);
        await getAvailableModels('openwebui', { baseUrl: 'http://b' });
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(store.modelCache.openwebui).toMatchObject({ models: ['llama'], endpoint: 'http://b' });
    });

    test('a failed fetch falls back to the stale cache, then the static list, with an error', async () => {
        store.modelCache = { anthropic: { models: ['cached'], fetchedAt: 0 } };
        fetch.mockResolvedValue(jsonResponse({}, false));
        expect(await getAvailableModels('anthropic', { apiKey: 'sk' }))
            .toMatchObject({ models: ['cached'], live: true, error: expect.any(String) });

        store.modelCache = {};
        const result = await getAvailableModels('anthropic', { apiKey: 'sk' });
        expect(result.models).toContain('claude-haiku-5-5');
        expect(result).toMatchObject({ live: false, error: expect.any(String) });
        expect(store.modelCache).toEqual({});
    });
});

describe('repairSavedModels', () => {
    const listModels = (...ids) => jsonResponse({ data: ids.map(id => ({ id })), has_more: false });

    test('replaces a retired model and a retired suggestion model, keeps served ones', async () => {
        store = { llmProvider: 'anthropic', anthropicApiKey: 'k', llmModel: 'claude-3-haiku-20240307', suggestionModel: 'claude-2' };
        fetch.mockResolvedValue(listModels('claude-opus-5-5', 'claude-haiku-5-5'));
        expect(await repairSavedModels()).toBe(true);
        expect(store).toMatchObject({ llmModel: 'claude-haiku-5-5', suggestionModel: '' });

        browser.storage.local.set.mockClear();
        expect(await repairSavedModels()).toBe(false);
        expect(browser.storage.local.set).not.toHaveBeenCalledWith(expect.objectContaining({ llmModel: expect.anything() }));
    });

    test('picks a model when none is saved', async () => {
        store = { llmProvider: 'openai', openaiApiKey: 'k' };
        fetch.mockResolvedValue(jsonResponse({ data: [{ id: 'gpt-9', created: 2 }, { id: 'gpt-9-mini', created: 1 }] }));
        await repairSavedModels();
        expect(store.llmModel).toBe('gpt-9-mini');
    });

    test('keeps the saved model when the list could not be fetched', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        store = { llmProvider: 'openai', openaiApiKey: 'k', llmModel: 'mine' };
        fetch.mockRejectedValue(new Error('offline'));
        expect(await repairSavedModels()).toBe(false);
        expect(store.llmModel).toBe('mine');
    });
});

describe('shouldProcessDomain', () => {
    test.each([
        'mail.google.com/mail/u/0', 'outlook.office.com/mail', 'www.paypal.com/myaccount', 'onlinebanking.example.com',
        'www.bankofamerica.com', 'vault.bitwarden.com', 'my.1password.com', 'mychart.hospital.org/login',
        'accounts.google.com/signin', 'login.example.com', 'auth.example.org/x', 'localhost/admin',
    ])('sensitive %s is skipped by default, even with no list', async url => {
        expect(await shouldProcessDomain(url)).toBe(false);
    });

    test.each(['en.wikipedia.org/wiki/Japan', 'news.ycombinator.com', 'docs.google.com/document', 'blog.example.com/login-tips'])(
        'ordinary %s is processed', async url => {
            expect(await shouldProcessDomain(url)).toBe(true);
        });

    test('blacklist mode keeps skipping sensitive sites alongside the user\'s list', async () => {
        store = { domainMode: 'blacklist', domainList: ['example.net'] };
        expect(await shouldProcessDomain('mail.google.com')).toBe(false);
        expect(await shouldProcessDomain('example.net/a')).toBe(false);
        expect(await shouldProcessDomain('wikipedia.org')).toBe(true);
    });

    test('in whitelist mode a sensitive site runs only if the user listed it', async () => {
        store = { domainMode: 'whitelist', domainList: ['mail.proton.me', 'login.*', 'example.com'] };
        expect(await shouldProcessDomain('mail.proton.me/inbox')).toBe(true);
        expect(await shouldProcessDomain('login.example.com')).toBe(true);
        expect(await shouldProcessDomain('fastmail.com')).toBe(false);
        expect(await shouldProcessDomain('example.com')).toBe(true);
        expect(await shouldProcessDomain('other.org')).toBe(false);
    });

    test('turning the defaults off processes sensitive sites again', async () => {
        store = { skipSensitiveDomains: false };
        expect(await shouldProcessDomain('mail.google.com')).toBe(true);
    });
});
