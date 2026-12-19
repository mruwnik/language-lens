import { jest } from '@jest/globals';

let storage;
let secrets;

beforeEach(() => {
    jest.resetModules();
    storage = {};
    browser.storage.local.get.mockImplementation(async keys => Object.fromEntries([keys].flat().filter(k => k in storage).map(k => [k, storage[k]])));
    browser.storage.local.set.mockImplementation(async update => { Object.assign(storage, update); });
    browser.storage.local.remove.mockImplementation(async keys => { [keys].flat().forEach(k => delete storage[k]); });
    secrets = require('../src/lib/secrets.js');
});

test('secrets are kept out of storage.local, so pages never see them or their changes', async () => {
    await secrets.setSecret('anthropicApiKey', 'sk-ant-1');
    expect(await secrets.getSecret('anthropicApiKey')).toBe('sk-ant-1');
    await secrets.removeSecret('anthropicApiKey');
    expect(await secrets.getSecret('anthropicApiKey')).toBeUndefined();
    expect(browser.storage.local.set).not.toHaveBeenCalled();
});

test('secrets an older version left in storage.local move out on first read, without overwriting newer ones', async () => {
    storage = { openaiApiKey: 'old-openai', syncAuth: { access_token: 'A' }, lastLanguage: 'ja' };
    await secrets.setSecret('openaiApiKey', 'new-openai');
    expect(await secrets.getSecret('syncAuth')).toEqual({ access_token: 'A' });
    expect(await secrets.getSecret('openaiApiKey')).toBe('new-openai');
    expect(storage).toEqual({ lastLanguage: 'ja' });

    // Another context (popup, background) opening later finds them moved.
    jest.resetModules();
    expect(await require('../src/lib/secrets.js').getSecret('syncAuth')).toEqual({ access_token: 'A' });
});

test('a store that cannot open fails loudly', async () => {
    global.indexedDB = { open: () => { throw new Error('IndexedDB unavailable'); } };
    await expect(secrets.setSecret('googleApiKey', 'k')).rejects.toThrow(/unavailable/);
});
