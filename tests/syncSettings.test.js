import { jest } from '@jest/globals';
import { initSyncSettings } from '../src/popup/syncSettings.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let storage;

beforeEach(() => {
    document.body.innerHTML = `
        <select id="syncBackend"><option value="local"></option><option value="sync"></option></select>
        <div id="syncFields" hidden>
          <input id="syncServer"><input id="syncDeck">
          <button id="syncLogin"></button><button id="syncNow"></button><span id="syncStatus"></span>
        </div>`;
    storage = {};
    global.browser = {
        storage: {
            local: {
                get: jest.fn(async keys => Object.fromEntries([keys].flat().filter(k => k in storage).map(k => [k, storage[k]]))),
                set: jest.fn(async update => Object.assign(storage, update)),
            },
            onChanged: { addListener: jest.fn() },
        },
        permissions: { request: jest.fn(async () => true) },
        runtime: { sendMessage: jest.fn(async () => ({ state: 'ok', message: 'Synced ja' })) },
    };
});

const $ = id => document.getElementById(id);

test('choosing sync shows its fields; each language has its own deck, defaulting to its code', async () => {
    const showDeck = await initSyncSettings();
    await showDeck('ja');
    expect($('syncDeck').value).toBe('ja');
    $('syncBackend').value = 'sync';
    $('syncBackend').dispatchEvent(new Event('change'));
    await tick();
    expect($('syncFields').hidden).toBe(false);
    $('syncDeck').value = 'japanese';
    $('syncDeck').dispatchEvent(new Event('change'));
    await tick();
    expect(storage.syncSettings).toMatchObject({ enabled: true, decks: { ja: 'japanese' } });
    await showDeck('zh');
    expect($('syncDeck').value).toBe('zh');
});

test('log in asks for the server\'s origin within the click, then has the background run the flow', async () => {
    await initSyncSettings();
    $('syncServer').value = 'https://pi.example:8443/';
    $('syncLogin').click();
    expect(browser.permissions.request).toHaveBeenCalledWith({ origins: ['https://pi.example/*'] });
    await tick(); await tick();
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: 'SYNC_LOGIN', server: 'https://pi.example:8443' });
    expect(storage.syncSettings).toMatchObject({ enabled: true, server: 'https://pi.example:8443' });
});

test('on Firefox, log in also asks to share learning activity; declining keeps sync off', async () => {
    browser.runtime.getBrowserInfo = jest.fn();
    browser.permissions.request.mockResolvedValue(false);
    await initSyncSettings();
    $('syncServer').value = 'https://pi.example';
    $('syncLogin').click();
    expect(browser.permissions.request).toHaveBeenCalledWith({ origins: ['https://pi.example/*'], data_collection: ['websiteActivity'] });
    await tick(); await tick();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    expect(storage.syncSettings?.enabled).toBeFalsy();
    expect($('syncStatus').textContent).toMatch(/learning activity/);
});

test('moving away from a server or deck this browser has synced with asks first', async () => {
    storage = {
        syncSettings: { enabled: true, server: 'https://a.example', decks: {} },
        ja: { version: 2, items: {}, sync: { server: 'https://a.example', deck: 'ja' } },
    };
    const showDeck = await initSyncSettings();
    await showDeck('ja');
    const prompt = () => $('syncSwitch');
    const change = (id, value) => {
        $(id).value = value;
        $(id).dispatchEvent(new Event('change'));
        return tick();
    };

    await change('syncServer', 'https://b.example');
    expect(storage.syncSettings.server).toBe('https://a.example');
    expect(prompt().hidden).toBe(false);
    expect(prompt().textContent).toContain('https://a.example');
    $('syncLogin').click();
    expect(browser.permissions.request).not.toHaveBeenCalled();
    prompt().querySelector('.cancel').click();
    await tick();
    expect($('syncServer').value).toBe('https://a.example');
    expect(prompt().hidden).toBe(true);

    await change('syncServer', 'https://b.example');
    prompt().querySelector('.confirm').click();
    await tick();
    expect(storage.syncSettings.server).toBe('https://b.example');
    expect(prompt().hidden).toBe(true);

    storage.ja.sync.server = 'https://b.example';
    await change('syncDeck', 'japanese');
    expect(storage.syncSettings.decks).toEqual({});
    prompt().querySelector('.confirm').click();
    await tick();
    expect(storage.syncSettings.decks).toEqual({ ja: 'japanese' });
});

test('no login without a valid URL or the permission', async () => {
    await initSyncSettings();
    $('syncServer').value = 'not a url';
    $('syncLogin').click();
    expect(browser.permissions.request).not.toHaveBeenCalled();
    $('syncServer').value = 'http://pi.example';
    $('syncLogin').click();
    expect(browser.permissions.request).not.toHaveBeenCalled();
    expect($('syncStatus').textContent).toMatch(/https/);
    browser.permissions.request.mockResolvedValue(false);
    $('syncServer').value = 'https://pi.example';
    $('syncLogin').click();
    await tick(); await tick();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    expect($('syncStatus').textContent).toMatch(/not granted/);
});

test('status shows login state, last sync time and last error, following storage changes', async () => {
    const at = '2026-12-19T10:00:00.000Z';
    storage = { syncAccount: 'https://pi.example', syncStatus: { state: 'ok', message: 'Synced ja', at } };
    await initSyncSettings();
    const row = name => $('syncStatus').querySelector(`[data-row="${name}"]`)?.textContent ?? '';
    expect(row('account')).toMatch(/Logged in/);
    expect(row('synced')).toContain(new Date(at).toLocaleString());
    expect(row('error')).toBe('');

    const [listener] = browser.storage.onChanged.addListener.mock.calls[0];
    listener({ syncAccount: { newValue: undefined }, syncStatus: { newValue: { state: 'login', message: 'Log in again', at } } }, 'local');
    expect(row('account')).toMatch(/Not logged in/);
    expect(row('error')).toMatch(/Log in again/);
    expect(row('synced')).toBe('');
});
