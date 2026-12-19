import { jest } from '@jest/globals';
const fs = require('fs');
const path = require('path');

test('Chrome, which has only `chrome`, gets it as `browser`', () => {
    const saved = global.browser;
    try {
        delete global.browser;
        global.chrome = { runtime: {} };
        jest.isolateModules(() => require('../src/lib/browser.js'));
        expect(global.browser).toBe(global.chrome);
    } finally {
        global.browser = saved;
        delete global.chrome;
    }
});

test.each(['src/background/background.js', 'src/content/contentScript.js', 'src/popup/popup.js'])(
    '%s sets up `browser` before anything else', file => {
        const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        expect(source.match(/^import .*$/m)[0]).toMatch(/lib\/browser\.js['"];$/);
    });

test('the manifest loads as a Chrome service worker and as Firefox background scripts', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../public/manifest.json'), 'utf8'));
    expect(manifest.background).toEqual({ service_worker: 'background.js', scripts: ['background.js'] });
    // Before 121, each browser refuses or doesn't start a background that also names the other's key.
    expect(manifest.minimum_chrome_version).toBe('121');
    expect(parseFloat(manifest.browser_specific_settings.gecko.strict_min_version)).toBeGreaterThanOrEqual(121);
});
