import { jest } from '@jest/globals';
import { handleSiteMessage } from '../src/background/sites.js';
import { setSiteEnabled } from '../src/lib/settings.js';

let store;
beforeEach(() => {
    jest.clearAllMocks();
    store = {};
    browser.storage.local.get.mockImplementation(async keys => Object.fromEntries([keys].flat().filter(k => k in store).map(k => [k, store[k]])));
    browser.storage.local.set.mockImplementation(async updates => { Object.assign(store, updates); });
});

const tab = url => ({ tab: { id: 1, url }, url, frameId: 0 });

describe('the in-page question', () => {
    test('yes allows the host the answer came from; the page names no host', async () => {
        await handleSiteMessage({ type: 'SITE_DECISION', decision: 'yes', host: 'bank.com' }, tab('https://blog.example.com/post?x=1'));
        expect(store.domainList).toEqual(['lesswrong.com', 'blog.example.com']);
    });

    test('not here and ignored are remembered; ignored never undoes not here', async () => {
        await handleSiteMessage({ type: 'SITE_DECISION', decision: 'no' }, tab('https://a.example.com/'));
        await handleSiteMessage({ type: 'SITE_DECISION', decision: 'ignored' }, tab('https://a.example.com/'));
        await handleSiteMessage({ type: 'SITE_DECISION', decision: 'ignored' }, tab('https://b.example.com/'));
        expect(store.sitePrompts).toEqual({ 'a.example.com': 'no', 'b.example.com': 'ignored' });
    });

    test.each([
        ['a site that was never asked about', 'https://mail.google.com/', 'yes'],
        ['a site already decided', 'https://www.lesswrong.com/', 'no'],
        ['an extension page', 'chrome-extension://abc/popup.html', 'yes'],
        ['an unknown answer', 'https://blog.example.com/', 'maybe'],
        ['a sub-frame', 'https://blog.example.com/', 'yes', 3],
    ])('refuses %s', async (_, url, decision, frameId = 0) => {
        const result = await handleSiteMessage({ type: 'SITE_DECISION', decision }, { ...tab(url), frameId });
        expect(result).toEqual({ error: expect.any(String) });
        expect(browser.storage.local.set).not.toHaveBeenCalled();
    });

    test('a message from outside a tab is refused', async () => {
        expect(await handleSiteMessage({ type: 'SITE_DECISION', decision: 'yes' }, { url: 'https://blog.example.com/' })).toEqual({ error: expect.any(String) });
    });

    test('other messages are not ours', () => {
        expect(handleSiteMessage({ type: 'OTHER' }, tab('https://x.com/'))).toBeUndefined();
    });
});

describe('the popup\'s switch for this site', () => {
    const sites = (over = {}) => ({ domainMode: 'whitelist', domainList: ['lesswrong.com'], skipSensitiveDomains: true, sitePrompts: {}, ...over });

    test('allowlist: on lists the exact host and forgets the answer; off unlists it and declines', () => {
        const on = setSiteEnabled(sites({ sitePrompts: { 'blog.example.com': 'no' } }), 'blog.example.com', true);
        expect(on).toEqual({ domainList: ['lesswrong.com', 'blog.example.com'], sitePrompts: {} });
        expect(setSiteEnabled(sites(on), 'blog.example.com', false)).toEqual({ domainList: ['lesswrong.com'], sitePrompts: { 'blog.example.com': 'no' } });
    });

    test('blocklist: off lists the host, on unlists it', () => {
        const off = setSiteEnabled(sites({ domainMode: 'blacklist', domainList: [] }), 'x.com', false);
        expect(off).toEqual({ domainList: ['x.com'] });
        expect(setSiteEnabled(sites({ domainMode: 'blacklist', ...off }), 'x.com', true)).toEqual({ domainList: [] });
    });
});
