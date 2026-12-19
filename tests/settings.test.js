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
    siteDecision,
    loadSiteSettings,
    migrateSiteSettings,
} from '../src/lib/settings.js';
import { getSecret } from '../src/lib/secrets.js';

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
    browser.storage.local.remove.mockImplementation(async keys => { [keys].flat().forEach(k => delete store[k]); });
    browser.permissions = { contains: jest.fn(async () => true) };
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
        // Path patterns are anchored at the host; a bare path at the start of the path.
        ['mybank.com/x/github.com/me', 'github.com/me', false],
        ['github.com/me/repo', 'github.com/me', true],
        ['github.com/meanwhile', 'github.com/me', false],
        ['evil.net/x/blog', '/blog', false],
        // Patterns typed in Unicode match the punycode hostname.
        ['xn--bnk-qla.de/login', 'bänk.de', true],
        ['www.xn--bnk-qla.de', '*.bänk.de', true],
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
            dailyUnpricedTokenLimit: 2_000_000,
            monthlyUnpricedTokenLimit: 20_000_000,
        });
        // Site settings live apart (loadSiteSettings), so pages never load the keys.
        expect(settings).not.toHaveProperty('domainMode');
    });

    test('a model without a known price is capped unless the cap was turned off', async () => {
        store = { dailyUnpricedTokenLimit: 0, monthlyUnpricedTokenLimit: 5e6 };
        expect(await loadLlmSettings()).toMatchObject({ dailyUnpricedTokenLimit: 0, monthlyUnpricedTokenLimit: 5e6 });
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
        // Keys go where content scripts can't read them.
        expect(store).toEqual({ llmProvider: 'anthropic', openwebuiBaseUrl: 'http://h:1' });
        expect(await getSecret('anthropicApiKey')).toBe('sk');
    });

    test('an empty API key clears it', async () => {
        store = { openaiApiKey: 'old' };
        await saveLlmSettings({ llmProvider: 'openai', apiKey: '' });
        expect(await getSecret('openaiApiKey')).toBe('');
        expect(store).not.toHaveProperty('openaiApiKey');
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

    test('openwebui is asked nothing over plain http off this machine or before access is granted', async () => {
        const plain = await getAvailableModels('openwebui', { baseUrl: 'http://llm.example.com', apiKey: 'k' });
        expect(plain.error).toMatch(/https/);
        browser.permissions.contains.mockResolvedValue(false);
        const ungranted = await getAvailableModels('openwebui', { baseUrl: 'https://llm.example.com', apiKey: 'k' });
        expect(ungranted.error).toMatch(/access/);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('uses a fresh cache, refetches when forced or the base URL changes', async () => {
        fetch.mockResolvedValue(jsonResponse({ data: [{ id: 'llama' }] }));
        await getAvailableModels('openwebui', { baseUrl: 'http://localhost:1' });
        await getAvailableModels('openwebui', { baseUrl: 'http://localhost:1' });
        expect(fetch).toHaveBeenCalledTimes(1);
        await getAvailableModels('openwebui', { baseUrl: 'http://localhost:1', force: true });
        expect(fetch).toHaveBeenCalledTimes(2);
        await getAvailableModels('openwebui', { baseUrl: 'http://localhost:2' });
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(store.modelCache.openwebui).toMatchObject({ models: ['llama'], endpoint: 'http://localhost:2' });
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

const SITES = { domainMode: 'whitelist', domainList: ['lesswrong.com'], skipSensitiveDomains: true, sitePrompts: {} };
const decide = (url, settings = {}) => siteDecision(url, { ...SITES, ...settings });

describe('siteDecision', () => {
    test.each([
        'https://mail.google.com/mail/u/0', 'https://outlook.office.com/mail', 'https://www.paypal.com/myaccount',
        'https://onlinebanking.example.com', 'https://www.bankofamerica.com', 'https://vault.bitwarden.com',
        'https://my.1password.com', 'https://mychart.hospital.org/login', 'https://accounts.google.com/signin',
        'https://login.example.com', 'https://auth.example.org/x', 'http://localhost/admin',
        // From the audit: sent before.
        'https://docs.google.com/document/d/1', 'https://myaccount.google.com', 'https://mail.yahoo.com', 'https://www.icloud.com/mail',
        'https://app.slack.com/client', 'https://web.whatsapp.com', 'https://discord.com/channels/1', 'https://www.messenger.com',
        'https://online.citi.com', 'https://www.americanexpress.com', 'https://www.schwab.com', 'https://www.fidelity.com',
        'https://www.capitalone.com', 'https://www.ing.de', 'https://www.sparkasse.de', 'https://app.monzo.com', 'https://lastpass.com',
        'https://signin.aws.amazon.com', 'https://console.aws.amazon.com', 'https://github.com/settings/tokens',
        'https://platform.openai.com/api-keys', 'https://console.anthropic.com/settings/keys',
        'https://sso.example.com', 'https://id.example.com', 'https://example.com/login', 'https://www.irs.gov', 'https://www.healthcare.gov',
        'https://www.zocdoc.com', 'http://[::1]/', 'http://192.168.1.1', 'http://10.0.0.7/x', 'http://172.20.1.1', 'http://printer.local',
        // A trailing dot is the same host.
        'https://mail.google.com./mail',
    ])('sensitive %s is skipped, also when the allowlist matches it broadly', url => {
        expect(decide(url)).toBe('skip');
        expect(decide(url, { domainList: ['*'] })).toBe('skip');
        expect(decide(url, { domainMode: 'blacklist', domainList: [] })).toBe('skip');
    });

    test('an exact host the user listed runs, even when sensitive', () => {
        expect(decide('https://mail.proton.me/inbox', { domainList: ['mail.proton.me'] })).toBe('process');
        expect(decide('https://mail.proton.me/inbox', { domainList: ['proton.me'] })).toBe('skip');
        expect(decide('https://login.example.com', { domainList: ['login.*'] })).toBe('skip');
    });

    test.each(['file:///home/me/statement.html', 'ftp://example.com/x', 'about:blank', 'chrome-extension://abc/popup.html'])(
        'non-web %s is skipped', url => {
            expect(decide(url, { domainList: ['*'] })).toBe('skip');
        });

    test('allowlist: listed runs, a declined or ignored site is skipped, anything else asks', () => {
        expect(decide('https://www.lesswrong.com/posts/x')).toBe('process');
        expect(decide('https://blog.example.com/post', { sitePrompts: { 'blog.example.com': 'no' } })).toBe('skip');
        expect(decide('https://blog.example.com/post', { sitePrompts: { 'blog.example.com': 'ignored' } })).toBe('skip');
        expect(decide('https://blog.example.com/post')).toBe('ask');
        expect(decide('https://BLOG.example.com./post')).toBe('ask');
    });

    test('blocklist: listed is skipped, anything else runs, nothing asks', () => {
        const block = { domainMode: 'blacklist', domainList: ['example.net'] };
        expect(decide('https://example.net/a', block)).toBe('skip');
        expect(decide('https://en.wikipedia.org/wiki/Japan', block)).toBe('process');
    });

    test('turning the sensitive defaults off', () => {
        expect(decide('https://mail.google.com', { domainMode: 'blacklist', domainList: [], skipSensitiveDomains: false })).toBe('process');
        expect(decide('file:///x.html', { domainMode: 'blacklist', domainList: [], skipSensitiveDomains: false })).toBe('skip');
    });
});

describe('site settings', () => {
    test('a new install allows LessWrong and asks elsewhere', async () => {
        store = {};
        expect(await loadSiteSettings()).toEqual(SITES);
    });

    test('only the site fields are read, never keys', async () => {
        store = { openaiApiKey: 'secret' };
        await loadSiteSettings();
        browser.storage.local.get.mock.calls.forEach(([keys]) => expect(keys).not.toContain('openaiApiKey'));
    });

    test('an old blocklist install moves to the allowlist; its plain hosts are remembered as declined', async () => {
        store = { domainMode: 'blacklist', domainList: ['example.net', 'https://www.Foo.com/', '*.ads.*', 'news.com/sport'] };
        await migrateSiteSettings();
        expect(store).toMatchObject({
            domainMode: 'whitelist',
            domainList: ['lesswrong.com'],
            sitePrompts: { 'example.net': 'no', 'www.foo.com': 'no' },
            siteSettingsVersion: 1,
        });
    });

    test('an old allowlist install keeps its sites and gains LessWrong; migrating twice changes nothing', async () => {
        store = { domainMode: 'whitelist', domainList: ['example.org'] };
        await migrateSiteSettings();
        expect(store.domainList).toEqual(['example.org', 'lesswrong.com']);
        store.domainMode = 'blacklist';
        await migrateSiteSettings();
        expect(store.domainMode).toBe('blacklist');
    });
});
