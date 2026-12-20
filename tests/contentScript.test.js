import { jest } from '@jest/globals';
import { dispatchTrusted, shadowOf, trustedClick } from './trusted.js';

const tipOf = word => shadowOf(word.querySelector('.language-lens-tooltip'));

// What siteDecision says for a URL; 'process' unless a test says otherwise.
let mockSite;
jest.mock('../src/lib/settings.js', () => ({
    ...jest.requireActual('../src/lib/settings.js'),
    loadSiteSettings: async () => ({}),
    siteDecision: url => mockSite(url),
}));

const advance = ms => jest.advanceTimersByTimeAsync(ms);
// Long enough for a dwell, the request coalescing and a reply.
const settle = () => advance(1000);

let storage;
let storageListeners;
const storageListener = (changes, area) => Promise.all(storageListeners.map(fn => fn(changes, area)));
let ports;
let reply;
let observed;
let far;
let ratio;

const rewriteAll = ({ text, candidates }, vocab, pick = options => options[0]) => {
    const segments = [];
    let pos = 0;
    candidates.forEach(c => {
        const option = pick(vocab[c.key].filter(o => c.items.includes(o.item)));
        segments.push({ t: text.slice(pos, c.start) }, { w: c.key, item: option.item, native: option.native, reading: '' });
        pos = c.end;
    });
    return [...segments, { t: text.slice(pos) }];
};

const visible = el => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.language-lens-tooltip').forEach(n => n.remove());
    return clone.textContent;
};
const requests = () => ports.map(p => p.sent.find(m => m.type === 'REWRITE')).filter(Boolean);
const requestedTexts = () => requests().flatMap(r => r.payload.sentences.map(s => s.text));
const cancels = () => ports.flatMap(p => p.sent.filter(m => m.type === 'CANCEL'));

beforeEach(() => {
    jest.useFakeTimers();
    // Earlier tests' content scripts still watch the old body.
    document.documentElement.replaceChild(document.createElement('body'), document.body);
    storage = {
        lastLanguage: 'ja',
        ja: { settings: {}, words: { eat: { native: '食べる', ruby: 'たべる', useKanji: true }, fish: { native: '魚' } } },
    };
    ports = [];
    storageListeners = [];
    mockSite = () => 'process';
    observed = new Map();
    far = new Set();
    ratio = undefined;
    // Rewrites every candidate it is offered, unless a test says otherwise.
    reply = (port, { sentences, vocab }) => setTimeout(() => {
        port.deliver({ type: 'PARTIAL_RESULT', rewrites: Object.fromEntries(sentences.map(s => [s.id, rewriteAll(s, vocab)])) });
        port.deliver({ type: 'TRANSLATION_COMPLETE' });
    }, 100);
    // Like the real observer: an initial report on observe, then reports as things move.
    global.IntersectionObserver = class {
        constructor(cb) { this.cb = cb; }
        observe(el) {
            if (observed.has(el)) return;
            observed.set(el, this);
            setTimeout(() => observed.get(el) === this && this.cb([{ target: el, isIntersecting: !far.has(el), intersectionRatio: ratio }]));
        }
        unobserve(el) { observed.delete(el); }
        disconnect() { [...observed].forEach(([el, io]) => io === this && observed.delete(el)); }
    };
    global.browser = {
        storage: {
            local: {
                get: jest.fn(async keys => Object.fromEntries([].concat(keys).filter(k => k in storage).map(k => [k, storage[k]]))),
                set: jest.fn(),
            },
            onChanged: { addListener: fn => { storageListeners.push(fn); } },
        },
        runtime: {
            sendMessage: jest.fn(async () => ({})),
            connect: () => {
                const port = {
                    sent: [],
                    onMessage: { addListener: fn => { port.deliver = fn; } },
                    onDisconnect: { addListener: fn => { port.drop = () => { port.closed = true; fn(); }; } },
                    disconnect: () => { port.closed = true; },
                    postMessage: msg => {
                        if (port.closed) throw new Error('Attempting to use a disconnected port object');
                        port.sent.push(msg);
                        if (msg.type === 'REWRITE') reply(port, msg.payload);
                    },
                };
                ports.push(port);
                return port;
            },
        },
    };
});

afterEach(() => jest.useRealTimers());

const start = async () => {
    jest.isolateModules(() => require('../src/content/contentScript.js'));
    await settle();
};

const changeVocab = async words => {
    const old = storage.ja;
    storage.ja = { settings: {}, words: { ...old.words, ...words } };
    await storageListener({ ja: { oldValue: old, newValue: storage.ja }, 'display:ja': { newValue: String(Math.random()) } }, 'local');
    await settle();
};

const report = (el, isIntersecting) => {
    if (isIntersecting) far.delete(el);
    else far.add(el);
    observed.get(el)?.cb([{ target: el, isIntersecting }]);
};

test('replaces words end to end and re-renders on vocabulary changes', async () => {
    document.body.innerHTML = '<p>I eat. Cats eat too.</p>';
    await start();

    const p = document.querySelector('p');
    expect(visible(p)).toBe('I 食べる. Cats 食べる too.');
    expect(requests()[0].payload).toMatchObject({ lang: 'ja', grammarLevel: 0, vocab: { eat: [{ item: '食べる', native: '食べる', ruby: 'たべる' }] } });

    await changeVocab({ cat: { native: '猫' } });
    expect(visible(p)).toBe('I 食べる. 猫 食べる too.');
});

test('a sentence through links and emphasis goes out whole and comes back with its markup', async () => {
    document.body.innerHTML = '<p>I <a href="/x">eat</a> <b>fish</b> today.</p>';
    await start();
    const p = document.querySelector('p');
    expect(requestedTexts()).toEqual(['I eat fish today.']);
    expect(visible(p)).toBe('I 食べる 魚 today.');
    expect(p.querySelector('a[href="/x"] .language-lens-word')).not.toBeNull();
    expect(p.querySelector('b .language-lens-word')).not.toBeNull();
    trustedClick(tipOf(p.querySelector('.language-lens-word')).querySelector('.language-lens-wrong'));
    expect(visible(p)).toBe('I eat fish today.');
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'MARK_BAD_REWRITE', sentence: 'I eat fish today.' }));

    p.appendChild(document.createTextNode(' Cats eat too.'));
    await settle();
    expect(requestedTexts()).toContain('Cats eat too.');
});

test('a change to furigana only redraws that item\'s words in place', async () => {
    document.body.innerHTML = '<p>I eat. Cats eat too.</p>';
    await start();
    const before = [...document.querySelectorAll('.language-lens-word')];
    const asked = requests().length;
    await changeVocab({ eat: { native: '食べる', ruby: 'たべる', useKanji: false } });
    expect([...document.querySelectorAll('.language-lens-word')]).toEqual(before);
    before.forEach(w => expect(w.isConnected).toBe(true));
    expect(requests()).toHaveLength(asked);
});

test('wrong here shows the sentence in English, records it, and that word is never offered for it again', async () => {
    document.body.innerHTML = '<p>I eat fish.</p>';
    await start();
    const p = document.querySelector('p');
    expect(visible(p)).toBe('I 食べる 魚.');
    trustedClick(tipOf(p.querySelector('.language-lens-word')).querySelector('.language-lens-wrong'));
    expect(visible(p)).toBe('I eat fish.');
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
        type: 'MARK_BAD_REWRITE', lang: 'ja', sentence: 'I eat fish.', item: '食べる', native: '食べる', fromLlm: true,
    });
    expect(browser.runtime.sendMessage.mock.calls.flat().some(m => m.type === 'RECORD_EVENTS')).toBe(false);

    await changeVocab({ cat: { native: '猫' } });
    const last = requests().at(-1).payload.sentences.find(x => x.text === 'I eat fish.');
    expect(last.candidates.map(c => c.key)).toEqual(['fish']);
    expect(visible(p)).toBe('I eat 魚.');
});

test('"got it" in the tooltip is recorded as hard', async () => {
    document.body.innerHTML = '<p>I eat fish.</p>';
    await start();
    trustedClick(tipOf(document.querySelector('.language-lens-word')).querySelector('.language-lens-knew'));
    await advance(10);
    const events = browser.runtime.sendMessage.mock.calls.flat().filter(m => m.type === 'RECORD_EVENTS').flatMap(m => m.events);
    expect(events.map(e => e.event)).toEqual(['hard']);
});

test('a key with several items offers them all; the one the rewrite picked is shown, seen and blocked', async () => {
    ratio = 1;
    document.hasFocus = () => true;
    storage.ja = {
        version: 2,
        settings: {},
        items: { 時間: { keys: ['time'], reading: 'じかん' }, 回: { keys: ['time'], reading: 'かい', gloss: 'an occurrence' } },
    };
    reply = (port, { sentences, vocab }) => setTimeout(() => {
        port.deliver({ type: 'PARTIAL_RESULT', rewrites: Object.fromEntries(sentences.map(s => [s.id, rewriteAll(s, vocab, o => o.at(-1))])) });
        port.deliver({ type: 'TRANSLATION_COMPLETE' });
    }, 100);
    document.body.innerHTML = '<p>I went three times.</p>';
    await start();
    const p = document.querySelector('p');
    const { payload } = requests()[0];
    expect(payload.vocab.time).toEqual([
        { item: '時間', native: '時間', ruby: 'じかん' },
        { item: '回', native: '回', ruby: 'かい', gloss: 'an occurrence' },
    ]);
    expect(payload.sentences[0].candidates[0].items).toEqual(['時間', '回']);
    expect(visible(p)).toBe('I went three 回.');

    await advance(3000);
    const sent = type => browser.runtime.sendMessage.mock.calls.map(([m]) => m).filter(m => m.type === type);
    expect(sent('RECORD_EVENTS').flatMap(m => m.events).map(e => [e.item, e.event])).toEqual([['回', 'recognized']]);
    expect(sent('RECORD_SHOWN').flatMap(m => m.shown)).toEqual([{ item: '回', kanji: ['回'] }]);

    trustedClick(tipOf(p.querySelector('.language-lens-word')).querySelector('.language-lens-wrong'));
    expect(sent('MARK_BAD_REWRITE')[0]).toMatchObject({ item: '回', native: '回' });
    const old = storage.ja;
    storage.ja = { ...old, items: { ...old.items, 猫: { keys: ['cat'] } } };
    await storageListener({ ja: { oldValue: old, newValue: storage.ja }, 'display:ja': { newValue: String(Math.random()) } }, 'local');
    await settle();
    expect(requests().at(-1).payload.sentences[0].candidates[0].items).toEqual(['時間']);
    expect(visible(p)).toBe('I went three 時間.');
});

test('after ten minutes of reading, a review card asks about words this page showed', async () => {
    ratio = 1;
    document.hasFocus = () => true;
    storage.ja.words = { eat: { native: '食べる', ruby: 'たべる' }, fish: { native: '魚' }, cat: { native: '猫' } };
    browser.runtime.sendMessage.mockImplementation(async m => (m.type === 'REVIEW_SLOT' ? { ok: true } : {}));
    document.body.innerHTML = '<p>I eat fish. The cat sat.</p>';
    await start();
    await advance(2000); // seen for a second
    for (let minute = 0; minute < 10; minute++) {
        dispatchTrusted(document, new Event('scroll'));
        await advance(60000);
    }
    await advance(2000);
    const host = document.body.lastElementChild;
    expect(host.tagName).toBe('DIV');
    expect(host.shadowRoot).toBeNull(); // closed
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: 'REVIEW_SLOT', now: expect.any(Number) });
});

test('no card when fewer than three words were shown', async () => {
    ratio = 1;
    document.hasFocus = () => true;
    browser.runtime.sendMessage.mockImplementation(async m => (m.type === 'REVIEW_SLOT' ? { ok: true } : {}));
    document.body.innerHTML = '<p>I eat fish.</p>';
    await start();
    for (let minute = 0; minute < 12; minute++) {
        dispatchTrusted(document, new Event('scroll'));
        await advance(60000);
    }
    expect(browser.runtime.sendMessage.mock.calls.some(([m]) => m.type === 'REVIEW_SLOT')).toBe(false);
    expect(document.body.lastElementChild.tagName).toBe('P');
});

test('English stays until the answer comes, however long it takes', async () => {
    let answer;
    reply = (port, payload) => { answer = () => reply.real(port, payload); };
    reply.real = (port, { sentences, vocab }) => {
        port.deliver({ type: 'PARTIAL_RESULT', rewrites: Object.fromEntries(sentences.map(s => [s.id, rewriteAll(s, vocab)])) });
        port.deliver({ type: 'TRANSLATION_COMPLETE' });
    };
    document.body.innerHTML = '<p>I eat.</p>';
    await start();
    await advance(5 * 60 * 1000);
    expect(visible(document.querySelector('p'))).toBe('I eat.');
    answer();
    expect(visible(document.querySelector('p'))).toBe('I 食べる.');
});

test('a node that changed while pending stays as it is; the rest of its block is asked for again', async () => {
    let answer;
    const real = (port, { sentences, vocab }) => {
        port.deliver({ type: 'PARTIAL_RESULT', rewrites: Object.fromEntries(sentences.map(s => [s.id, rewriteAll(s, vocab)])) });
        port.deliver({ type: 'TRANSLATION_COMPLETE' });
    };
    reply = (port, payload) => { answer = () => real(port, payload); };
    document.body.innerHTML = '<p>I eat <span>5</span> fish.</p>';
    await start();
    document.querySelector('span').firstChild.data = '6';
    reply = real;
    answer();
    await settle();
    expect(visible(document.querySelector('p'))).toBe('I 食べる 6 魚.');
});

test('text added to a block while its answer is pending is asked for once that answer is in', async () => {
    let answer;
    const real = (port, { sentences, vocab }) => {
        port.deliver({ type: 'PARTIAL_RESULT', rewrites: Object.fromEntries(sentences.map(s => [s.id, rewriteAll(s, vocab)])) });
        port.deliver({ type: 'TRANSLATION_COMPLETE' });
    };
    reply = (port, payload) => { answer = () => real(port, payload); };
    document.body.innerHTML = '<p>I eat.</p>';
    await start();
    document.querySelector('p').appendChild(document.createElement('i')).textContent = ' We eat fish.';
    await settle();
    reply = real;
    answer();
    await settle();
    expect(requestedTexts()).toEqual(['I eat.', 'We eat fish.']);
    expect(visible(document.querySelector('p'))).toBe('I 食べる. We 食べる 魚.');
});

test('text out of range is done once it has been in range for a moment, also after vocabulary changes', async () => {
    document.body.innerHTML = '<p id="near">I eat.</p><section><p id="far">We eat fish.</p></section>';
    const farP = document.getElementById('far');
    far.add(farP);
    await start();
    expect(visible(farP)).toBe('We eat fish.');

    report(farP, true);
    await settle();
    expect(visible(farP)).toBe('We 食べる 魚.');

    // Its words change with the vocabulary only once it is back in range.
    far.add(farP);
    await changeVocab({ fish: { native: 'さかな' } });
    expect(visible(farP)).toBe('We eat fish.');
    report(farP, true);
    await settle();
    expect(visible(farP)).toBe('We 食べる さかな.');
});

test('fast scrolling requests only where it settles; leaving cancels', async () => {
    reply = () => {};
    const blocks = Array.from({ length: 50 }, (_, i) => `<p>Block ${i}: I eat fish.</p>`);
    document.body.innerHTML = blocks.join('');
    const ps = [...document.querySelectorAll('p')];
    ps.forEach(p => far.add(p));
    await start();
    expect(requests()).toHaveLength(0);

    // Each block is in range for 100ms, except where the scroll stops.
    for (const [i, p] of ps.entries()) {
        report(p, true);
        await advance(100);
        if (i < 40 || i > 42) report(p, false);
    }
    await settle();
    expect(requestedTexts()).toEqual(['Block 40: I eat fish.', 'Block 41: I eat fish.', 'Block 42: I eat fish.']);
    expect(cancels()).toEqual([]);

    // Scrolling on before the answers came: the background is told to drop them.
    const ids = requests().flatMap(r => r.payload.sentences).filter(s => s.text.startsWith('Block 41')).map(s => s.id);
    report(ps[41], false);
    expect(cancels()).toEqual([{ type: 'CANCEL', ids }]);

    // Back again: requested anew, since it was cancelled; the others aren't asked twice.
    report(ps[41], true);
    await settle();
    expect(requestedTexts().filter(t => t.startsWith('Block 41'))).toHaveLength(2);
    expect(requestedTexts().filter(t => t.startsWith('Block 40'))).toHaveLength(1);
});

test('text whose request the background dropped is asked for again', async () => {
    const answer = reply;
    reply = () => {};
    document.body.innerHTML = '<p>I eat.</p><p>We eat fish.</p>';
    await start();
    expect(requests()).toHaveLength(1);

    reply = answer;
    ports[0].drop();
    await settle();
    expect(requests()).toHaveLength(2);
    expect(requests()[1].payload.sentences.map(s => s.text)).toEqual(['I eat.', 'We eat fish.']);
    expect([...document.querySelectorAll('p')].map(visible)).toEqual(['I 食べる.', 'We 食べる 魚.']);
});

test('text that was rendered is not requested again when scrolled back to', async () => {
    document.body.innerHTML = '<p>I eat.</p>';
    await start();
    const p = document.querySelector('p');
    report(p, false);
    report(p, true);
    await settle();
    expect(requests()).toHaveLength(1);
    expect(visible(p)).toBe('I 食べる.');
});

test('roots arriving close together share one request', async () => {
    document.body.innerHTML = '<p>Nothing here.</p>';
    await start();
    const first = document.createElement('p');
    first.textContent = 'I eat.';
    const second = document.createElement('p');
    second.textContent = 'You eat fish.';
    document.body.appendChild(first);
    await advance(10);
    document.body.appendChild(second);
    await settle();
    expect(requests()).toHaveLength(1);
    expect(requestedTexts()).toEqual(['I eat.', 'You eat fish.']);
});

test('on-screen sentences are marked so they go first', async () => {
    document.body.innerHTML = '<p id="a">I eat.</p><p id="b">We eat fish.</p>';
    document.getElementById('a').getBoundingClientRect = () => ({ top: 10, bottom: 30, left: 0, right: 100 });
    document.getElementById('b').getBoundingClientRect = () => ({ top: 2000, bottom: 2020, left: 0, right: 100 });
    await start();
    const sentences = requests()[0].payload.sentences;
    expect(sentences.map(s => [s.text, s.visible])).toEqual([['I eat.', true], ['We eat fish.', false]]);
});

describe('sites not yet decided', () => {
    const ARTICLE = `<article><p>${Array.from({ length: 150 }, () => 'I eat fish').join(', ')}.</p></article>`;
    let shadow;
    beforeEach(() => {
        mockSite = () => 'ask';
        const attach = Element.prototype.attachShadow;
        jest.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (init) {
            shadow = attach.call(this, init);
            return shadow;
        });
    });
    afterEach(() => jest.restoreAllMocks());
    const button = label => [...shadow.querySelectorAll('button')].find(b => b.textContent === label);
    const decisions = () => browser.runtime.sendMessage.mock.calls.map(([m]) => m).filter(m => m.type === 'SITE_DECISION');

    test('nothing is sent while the question is open; yes starts without a reload', async () => {
        document.body.innerHTML = ARTICLE;
        await start();
        expect(ports).toEqual([]);
        expect(shadow.textContent).toContain('Language Lens on localhost?');
        trustedClick(button('Yes'));
        expect(decisions()).toEqual([{ type: 'SITE_DECISION', decision: 'yes' }]);
        mockSite = () => 'process';
        await storageListener({ domainList: { newValue: ['localhost'] } }, 'local');
        await settle();
        expect(requestedTexts().length).toBeGreaterThan(0);
        expect(visible(document.querySelector('p'))).toContain('食べる');
    });

    test('not here is remembered and nothing is sent', async () => {
        document.body.innerHTML = ARTICLE;
        await start();
        trustedClick(button('Not here'));
        expect(decisions()).toEqual([{ type: 'SITE_DECISION', decision: 'no' }]);
        await settle();
        expect(ports).toEqual([]);
    });

    test('a page\'s own click answers nothing', async () => {
        document.body.innerHTML = ARTICLE;
        await start();
        button('Yes').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(decisions()).toEqual([]);
    });

    test('a question left open counts as ignored when the page goes', async () => {
        document.body.innerHTML = ARTICLE;
        await start();
        window.dispatchEvent(new Event('pagehide'));
        // Earlier tests' scripts still listen on this window, so only the kind is checked.
        expect(decisions().length).toBeGreaterThan(0);
        expect(decisions().every(d => d.decision === 'ignored')).toBe(true);
    });

    test('not asked on pages that are not reading material, or have a password field', async () => {
        document.body.innerHTML = '<p>I eat fish.</p>';
        await start();
        expect(Element.prototype.attachShadow).not.toHaveBeenCalled();
        document.body.innerHTML = `${ARTICLE}<input type="password">`;
        await start();
        expect(Element.prototype.attachShadow).not.toHaveBeenCalled();
    });
});

describe('pages that change under us', () => {
    test('a password field on the page stops everything and puts the page back', async () => {
        document.body.innerHTML = '<p>I eat fish.</p>';
        await start();
        const p = document.querySelector('p');
        expect(visible(p)).toBe('I 食べる 魚.');
        document.body.appendChild(document.createElement('input')).type = 'password';
        await settle();
        expect(visible(p)).toBe('I eat fish.');
        document.body.appendChild(document.createElement('p')).textContent = 'We eat fish.';
        await settle();
        expect(requestedTexts()).not.toContain('We eat fish.');
    });

    test('a page with a password field from the start is never sent', async () => {
        document.body.innerHTML = '<p>I eat fish.</p><input type="password">';
        await start();
        expect(ports).toEqual([]);
    });

    test('moving within a single-page app to a skipped path stops; back to an allowed one starts again', async () => {
        mockSite = url => (url.includes('/inbox') ? 'skip' : 'process');
        document.body.innerHTML = '<p>I eat fish.</p>';
        await start();
        const p = document.querySelector('p');
        expect(visible(p)).toBe('I 食べる 魚.');
        history.pushState({}, '', '/inbox');
        document.body.appendChild(document.createElement('div'));
        await settle();
        expect(visible(p)).toBe('I eat fish.');
        history.pushState({}, '', '/');
        window.dispatchEvent(new PopStateEvent('popstate'));
        await settle();
        expect(visible(p)).toBe('I 食べる 魚.');
    });
});

test('a page gets at most 100 sentences a minute; past that, words are replaced locally', async () => {
    document.body.innerHTML = Array.from({ length: 103 }, (_, i) => `<p>I eat fish number ${i}.</p>`).join('');
    await start();
    expect(requestedTexts()).toHaveLength(100);
    // The rest get the local replacement (about one sentence in three) rather than waiting.
    const asked = new Set(requestedTexts());
    const local = [...document.querySelectorAll('p')].filter((p, i) => !asked.has(`I eat fish number ${i}.`));
    expect(local).toHaveLength(3);
    expect(local.some(p => p.querySelector('.language-lens-word'))).toBe(true);
    await advance(61000);
    document.body.appendChild(document.createElement('p')).textContent = 'We eat fish later.';
    await settle();
    expect(requestedTexts()).toContain('We eat fish later.');
});

