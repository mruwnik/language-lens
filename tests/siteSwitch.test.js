import { jest } from '@jest/globals';
import { initSiteSwitch } from '../src/popup/siteSwitch.js';

let store;
let tabUrl;
beforeEach(() => {
    store = { domainMode: 'whitelist', domainList: ['lesswrong.com'] };
    tabUrl = 'https://blog.example.com/post';
    document.body.innerHTML = '<div id="siteSwitch"></div>';
    global.browser = {
        storage: {
            local: {
                get: jest.fn(async keys => Object.fromEntries([keys].flat().filter(k => k in store).map(k => [k, store[k]]))),
                set: jest.fn(async updates => { Object.assign(store, updates); }),
            },
        },
        tabs: { query: jest.fn(async () => [{ url: tabUrl }]) },
    };
});

const box = () => document.querySelector('#siteSwitch input[type="checkbox"]');
const text = () => document.getElementById('siteSwitch').textContent;
const toggle = async () => {
    box().click();
    await new Promise(resolve => setTimeout(resolve, 0));
};

test('names the tab\'s site and says it is not decided yet', async () => {
    await initSiteSwitch(document.getElementById('siteSwitch'));
    expect(text()).toContain('blog.example.com');
    expect(box().checked).toBe(false);
    expect(text()).toMatch(/not decided/i);
});

test('turning it on allows exactly this host; off declines it', async () => {
    await initSiteSwitch(document.getElementById('siteSwitch'));
    await toggle();
    expect(store.domainList).toEqual(['lesswrong.com', 'blog.example.com']);
    expect(box().checked).toBe(true);
    await toggle();
    expect(store.domainList).toEqual(['lesswrong.com']);
    expect(store.sitePrompts).toEqual({ 'blog.example.com': 'no' });
});

test('a sensitive site says why it is off, and can still be turned on by hand', async () => {
    tabUrl = 'https://mail.google.com/mail/u/0';
    await initSiteSwitch(document.getElementById('siteSwitch'));
    expect(text()).toMatch(/sensitive/i);
    await toggle();
    expect(box().checked).toBe(true);
});

test('pages that are not websites show nothing', async () => {
    tabUrl = 'about:addons';
    await initSiteSwitch(document.getElementById('siteSwitch'));
    expect(document.getElementById('siteSwitch').hidden).toBe(true);
});
