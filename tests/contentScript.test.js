import { jest } from '@jest/globals';

jest.mock('../src/lib/settings.js', () => ({ shouldProcessDomain: jest.fn(async () => true) }));

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('replaces words end to end, falls back locally, and re-renders on vocabulary changes', async () => {
    document.body.innerHTML = '<p>I eat fish. Cats eat too.</p>';
    let storageListener;
    const storage = {
        lastLanguage: 'ja',
        ja: { settings: {}, words: { eat: { native: '食べる', ruby: 'たべる', useKanji: true } } },
    };
    const posted = [];
    global.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    global.browser = {
        storage: {
            local: {
                get: jest.fn(async keys => Object.fromEntries([].concat(keys).filter(k => k in storage).map(k => [k, storage[k]]))),
                set: jest.fn(),
            },
            onChanged: { addListener: fn => { storageListener = fn; } },
        },
        runtime: {
            connect: () => {
                const port = {
                    onMessage: { addListener: fn => { port.deliver = fn; } },
                    onDisconnect: { addListener: () => {} },
                    disconnect: () => {},
                    postMessage: msg => {
                        posted.push(msg);
                        const ids = msg.payload.sentences.map(s => s.id);
                        setTimeout(() => {
                            port.deliver({ type: 'PARTIAL_RESULT', rewrites: Object.fromEntries(ids.map(id => [id, null])) });
                            port.deliver({ type: 'TRANSLATION_COMPLETE' });
                        });
                    },
                };
                return port;
            },
        },
    };

    jest.isolateModules(() => require('../src/content/contentScript.js'));
    for (let i = 0; i < 5; i++) await flush();

    expect(posted[0].type).toBe('REWRITE');
    expect(posted[0].payload).toMatchObject({ lang: 'ja', grammarLevel: 0, vocab: { eat: { native: '食べる', ruby: 'たべる' } } });
    const visible = () => {
        const clone = document.querySelector('p').cloneNode(true);
        clone.querySelectorAll('.language-lens-tooltip').forEach(n => n.remove());
        return clone.textContent;
    };
    expect(visible()).toBe('I 食べる fish. Cats 食べる too.');

    const old = storage.ja;
    storage.ja = { settings: {}, words: { ...old.words, fish: { native: '魚' } } };
    await storageListener({ ja: { oldValue: old, newValue: storage.ja } }, 'local');
    for (let i = 0; i < 5; i++) await flush();
    expect(visible()).toBe('I 食べる 魚. Cats 食べる too.');
});
