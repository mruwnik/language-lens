import { jest } from '@jest/globals';

jest.mock('../src/lib/settings.js', () => ({ shouldProcessDomain: jest.fn(async () => true) }));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const settle = () => wait(100);
// Retries an assertion while the content script works, so slow runs (coverage) don't flake.
const eventually = async check => {
    for (let i = 0; i < 50; i++) {
        try {
            return check();
        } catch {
            await wait(20);
        }
    }
    return check();
};

let storage;
let storageListener;
let posted;
let reply;
let observed;

const rewriteAll = ({ text, candidates }, vocab) => {
    const segments = [];
    let pos = 0;
    candidates.forEach(c => {
        segments.push({ t: text.slice(pos, c.start) }, { w: c.key, native: vocab[c.key].native, reading: '' });
        pos = c.end;
    });
    return [...segments, { t: text.slice(pos) }];
};

const place = (el, top) => {
    el.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 0, right: 100 });
};
const visible = el => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.language-lens-tooltip').forEach(n => n.remove());
    return clone.textContent;
};

beforeEach(() => {
    // Earlier tests' content scripts still watch the old body.
    document.documentElement.replaceChild(document.createElement('body'), document.body);
    storage = {
        lastLanguage: 'ja',
        ja: { settings: {}, words: { eat: { native: '食べる', ruby: 'たべる', useKanji: true } } },
    };
    posted = [];
    observed = new Map();
    // Rewrites every candidate it is offered, unless a test says otherwise.
    reply = (port, sentences, vocab) => setTimeout(() => {
        port.deliver({ type: 'PARTIAL_RESULT', rewrites: Object.fromEntries(sentences.map(s => [s.id, rewriteAll(s, vocab)])) });
        port.deliver({ type: 'TRANSLATION_COMPLETE' });
    });
    global.IntersectionObserver = class {
        constructor(cb) { this.cb = cb; }
        observe(el) { observed.set(el, this); }
        unobserve(el) { observed.delete(el); }
        disconnect() { [...observed].forEach(([el, io]) => io === this && observed.delete(el)); }
    };
    global.browser = {
        storage: {
            local: {
                get: jest.fn(async keys => Object.fromEntries([].concat(keys).filter(k => k in storage).map(k => [k, storage[k]]))),
                set: jest.fn(),
            },
            onChanged: { addListener: fn => { storageListener = fn; } },
        },
        runtime: {
            sendMessage: jest.fn(async () => ({})),
            connect: () => {
                const port = {
                    onMessage: { addListener: fn => { port.deliver = fn; } },
                    onDisconnect: { addListener: () => {} },
                    disconnect: () => {},
                    postMessage: msg => {
                        posted.push(msg);
                        reply(port, msg.payload.sentences, msg.payload.vocab);
                    },
                };
                return port;
            },
        },
    };
});

const start = async () => {
    jest.isolateModules(() => require('../src/content/contentScript.js'));
    await settle();
};

const changeVocab = async words => {
    const old = storage.ja;
    storage.ja = { settings: {}, words: { ...old.words, ...words } };
    await storageListener({ ja: { oldValue: old, newValue: storage.ja } }, 'local');
    await settle();
};

/** What the page's intersection observer would report once `el` scrolls into range. */
const scrollTo = async el => {
    place(el, 0);
    observed.get(el).cb([{ target: el, isIntersecting: true }]);
    await settle();
};

test('replaces words end to end and re-renders on vocabulary changes', async () => {
    document.body.innerHTML = '<p>I eat fish. Cats eat too.</p>';
    await start();

    const p = document.querySelector('p');
    await eventually(() => expect(visible(p)).toBe('I 食べる fish. Cats 食べる too.'));
    expect(posted[0].type).toBe('REWRITE');
    expect(posted[0].payload).toMatchObject({ lang: 'ja', grammarLevel: 0, vocab: { eat: { native: '食べる', ruby: 'たべる' } } });

    await changeVocab({ fish: { native: '魚' } });
    await eventually(() => expect(visible(p)).toBe('I 食べる 魚. Cats 食べる too.'));
});

test('text far from the viewport is done when it comes near, including after vocabulary changes', async () => {
    document.body.innerHTML = '<p id="near">I eat.</p><section><p id="far">We eat fish.</p></section>';
    const far = document.getElementById('far');
    place(far, 5000);
    await start();
    await eventually(() => expect(visible(document.getElementById('near'))).toBe('I 食べる.'));
    expect(visible(far)).toBe('We eat fish.');

    await scrollTo(far);
    await eventually(() => expect(visible(far)).toBe('We 食べる fish.'));

    place(far, 5000);
    await changeVocab({ fish: { native: '魚' } });
    await eventually(() => expect(observed.has(far)).toBe(true));
    expect(visible(far)).toBe('We eat fish.');
    await scrollTo(far);
    await eventually(() => expect(visible(far)).toBe('We 食べる 魚.'));
});

test('text in a parent taller than the viewport is processed', async () => {
    document.body.innerHTML = '<div id="tall">I eat.</div>';
    const tall = document.getElementById('tall');
    tall.getBoundingClientRect = () => ({ top: -3000, bottom: 9000, left: 0, right: 100 });
    await start();
    await eventually(() => expect(visible(tall)).toBe('I 食べる.'));
});

test('roots arriving close together share one request', async () => {
    document.body.innerHTML = '<p>Nothing here.</p>';
    await start();
    await wait(200);
    const first = document.createElement('p');
    first.textContent = 'I eat.';
    const second = document.createElement('p');
    second.textContent = 'You eat.';
    document.body.appendChild(first);
    await wait(10);
    document.body.appendChild(second);
    await wait(700);
    expect(posted).toHaveLength(1);
    expect(posted[0].payload.sentences.map(s => s.text)).toEqual(['I eat.', 'You eat.']);
});

test('renders local replacements if the background never answers', async () => {
    // A sentence that the fallback replaces a word in; which ones do is fixed per text.
    const { planNodes } = require('../src/content/pipeline.js');
    const { buildMatcher } = require('../src/lib/textProcessing.js');
    const text = ['I eat.', 'I eat!', 'We eat.', 'We eat!', 'They eat.', 'They eat!']
        .find(t => planNodes([document.createTextNode(t)], buildMatcher(['eat']), () => 0).jobs[0].parts[0].fallback);
    jest.useFakeTimers();
    try {
        reply = () => {};
        document.body.innerHTML = `<p>${text}</p>`;
        jest.isolateModules(() => require('../src/content/contentScript.js'));
        await jest.advanceTimersByTimeAsync(1000);
        expect(visible(document.querySelector('p'))).toBe(text);
        await jest.advanceTimersByTimeAsync(60000);
        expect(visible(document.querySelector('p'))).toBe(text.replace('eat', '食べる'));
    } finally {
        jest.useRealTimers();
    }
});
