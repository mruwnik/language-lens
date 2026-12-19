import { jest } from '@jest/globals';
import { collectTextNodes, renderNode, restoreOriginals, resetProcessed } from '../src/content/dom.js';
import { planNodes, piecesFor } from '../src/content/pipeline.js';
import { createSeenTracker } from '../src/content/seen.js';
import { buildMatcher } from '../src/lib/textProcessing.js';

const words = {
    eat: { native: '食べる', ruby: 'たべる' },
    cat: { native: '猫', ruby: 'ねこ', useKanji: true },
    you: { native: 'あなた' },
};

const ctx = (overrides = {}) => ({
    words,
    settings: {},
    onWord: jest.fn(),
    onHover: jest.fn(),
    onSpeak: jest.fn(),
    ...overrides,
});

const visibleText = el => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.language-lens-tooltip, rt').forEach(n => n.remove());
    return clone.textContent;
};

const setup = html => {
    document.body.innerHTML = html;
    resetProcessed();
    const nodes = collectTextNodes(document.body);
    return planNodes(nodes, buildMatcher(Object.keys(words)));
};

describe('local replacement', () => {
    test('replaces every sentence in a multi-sentence node and keeps the rest', () => {
        const { jobs, sentences } = setup('<p>Cats eat. I eat fish! Bye</p>');
        expect(sentences.map(s => s.text)).toEqual(['Cats eat.', 'I eat fish!']);
        const c = ctx();
        renderNode(jobs[0].node, piecesFor(jobs[0], {}), c);
        expect(visibleText(document.querySelector('p'))).toBe('猫 食べる. I 食べる fish! Bye');
        expect(c.onWord).toHaveBeenCalledTimes(3);
        expect(c.onWord.mock.calls.map(([, key]) => key)).toEqual(['cat', 'eat', 'eat']);
    });

    test('identical sentences in different nodes are sent once', () => {
        const { jobs, sentences } = setup('<p>I eat.</p><div>I eat.</div>');
        expect(jobs).toHaveLength(2);
        expect(sentences).toHaveLength(1);
    });

    test('renders ruby with DOM elements and the tooltip shows the original', () => {
        const { jobs } = setup('<p>We eat.</p>');
        renderNode(jobs[0].node, piecesFor(jobs[0], {}), ctx());
        const word = document.querySelector('.language-lens-word');
        expect(word.querySelector(':scope > ruby').textContent).toBe('食べるたべる');
        expect(word.querySelector(':scope > ruby > rt').textContent).toBe('たべる');
        expect(word.querySelector('.language-lens-tooltip-original').textContent).toBe('eat');
    });
});

describe('LLM rewrites', () => {
    test('render t, w and g segments; w uses the inflected form', () => {
        const { jobs, sentences } = setup('<p>You ate. The cat sat.</p>');
        const rewrites = {
            [sentences[0].id]: [{ w: 'you', native: 'あなた', reading: '' }, { g: 'は' }, { t: ' ate.' }],
            [sentences[1].id]: [{ t: 'The ' }, { w: 'cat', native: '猫', reading: 'ねこ' }, { t: ' sat.' }],
        };
        renderNode(jobs[0].node, piecesFor(jobs[0], rewrites), ctx());
        expect(visibleText(document.querySelector('p'))).toBe('あなたは ate. The 猫 sat.');
        expect(document.querySelector('.language-lens-grammar').textContent).toBe('は');
        const originals = [...document.querySelectorAll('.language-lens-tooltip-original')].map(n => n.textContent);
        expect(originals).toEqual(['You', 'cat']);
    });

    test('null rewrite falls back to local replacement for that sentence only', () => {
        const { jobs, sentences } = setup('<p>I eat. The cat sat.</p>');
        const rewrites = { [sentences[0].id]: null, [sentences[1].id]: [{ t: 'The cat sat.' }] };
        renderNode(jobs[0].node, piecesFor(jobs[0], rewrites), ctx());
        expect(visibleText(document.querySelector('p'))).toBe('I 食べる. The cat sat.');
    });

    test('page text and LLM output never become markup', () => {
        const { jobs, sentences } = setup('<p>&lt;img src=x onerror=alert(1)&gt; I eat.</p>');
        const evil = '<img src=x onerror=alert(2)>';
        const rewrites = { [sentences[0].id]: [{ t: '<img src=x onerror=alert(1)> I ' }, { w: 'eat', native: evil, reading: evil }, { t: '.' }] };
        renderNode(jobs[0].node, piecesFor(jobs[0], rewrites), ctx({ words: { ...words, eat: { native: evil, ruby: evil } } }));
        expect(document.querySelectorAll('img')).toHaveLength(0);
        expect(document.querySelector('p').textContent).toContain('<img src=x onerror=alert(1)>');
    });
});

describe('DOM bookkeeping', () => {
    test('our own output and code are never collected again', () => {
        const { jobs } = setup('<p>I eat.</p><code>eat()</code><script>eat</script>');
        expect(jobs).toHaveLength(1);
        renderNode(jobs[0].node, piecesFor(jobs[0], {}), ctx());
        resetProcessed();
        expect(collectTextNodes(document.body)).toEqual([]);
    });

    test('text added later under editable or code elements is skipped', () => {
        document.body.innerHTML = '<div contenteditable="true"><b>x</b></div><pre><span>x</span></pre>';
        resetProcessed();
        const typed = document.createTextNode('I eat');
        document.querySelector('b').appendChild(typed);
        const code = document.createTextNode('eat()');
        document.querySelector('pre span').appendChild(code);
        expect(collectTextNodes(typed)).toEqual([]);
        expect(collectTextNodes(document.querySelector('pre span'))).toEqual([]);
    });

    test('restoreOriginals puts the page text back', () => {
        const { jobs } = setup('<p>I eat fish.</p>');
        renderNode(jobs[0].node, piecesFor(jobs[0], {}), ctx());
        restoreOriginals(document.body);
        expect(document.querySelector('p').innerHTML).toBe('I eat fish.');
    });

    test('hover and speak call back with the key', () => {
        const { jobs } = setup('<p>I eat.</p>');
        const c = ctx();
        renderNode(jobs[0].node, piecesFor(jobs[0], {}), c);
        document.querySelector('.language-lens-word').dispatchEvent(new window.MouseEvent('mouseenter'));
        document.querySelector('.language-lens-speak-icon').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect(c.onHover).toHaveBeenCalledWith('eat');
        expect(c.onSpeak).toHaveBeenCalledWith('eat', '食べる');
    });
});

describe('seen tracking', () => {
    let observers;
    beforeEach(() => {
        jest.useFakeTimers();
        observers = [];
        global.IntersectionObserver = class {
            constructor(cb, options) { this.cb = cb; this.options = options; this.targets = new Set(); observers.push(this); }
            observe(el) { this.targets.add(el); }
            unobserve(el) { this.targets.delete(el); }
            disconnect() { this.targets.clear(); }
            fire(el, ratio) { this.cb([{ target: el, isIntersecting: ratio > 0, intersectionRatio: ratio }]); }
        };
    });
    afterEach(() => jest.useRealTimers());

    test('counts only after 50% visibility held for a second', () => {
        const onSeen = jest.fn();
        const tracker = createSeenTracker(onSeen);
        const el = document.createElement('span');
        document.body.appendChild(el);
        tracker.watch(el);
        const io = observers[0];
        expect(io.options.threshold).toEqual([0.5]);

        jest.advanceTimersByTime(5000);
        expect(onSeen).not.toHaveBeenCalled();

        io.fire(el, 0.3);
        jest.advanceTimersByTime(2000);
        expect(onSeen).not.toHaveBeenCalled();

        io.fire(el, 0.6);
        jest.advanceTimersByTime(500);
        io.fire(el, 0.1);
        jest.advanceTimersByTime(2000);
        expect(onSeen).not.toHaveBeenCalled();

        io.fire(el, 0.8);
        jest.advanceTimersByTime(1000);
        expect(onSeen).toHaveBeenCalledWith(el);
        expect(io.targets.has(el)).toBe(false);
    });

    test('detached elements are not counted', () => {
        const onSeen = jest.fn();
        const tracker = createSeenTracker(onSeen);
        const el = document.createElement('span');
        document.body.appendChild(el);
        tracker.watch(el);
        observers[0].fire(el, 1);
        el.remove();
        jest.advanceTimersByTime(1000);
        expect(onSeen).not.toHaveBeenCalled();
    });

    const setVisibility = state => {
        Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
        document.dispatchEvent(new window.Event('visibilitychange'));
    };

    test('nothing counts while the tab is hidden; dwell restarts when it is shown', () => {
        const onSeen = jest.fn();
        const tracker = createSeenTracker(onSeen);
        const el = document.createElement('span');
        document.body.appendChild(el);
        tracker.watch(el);
        observers[0].fire(el, 1);
        jest.advanceTimersByTime(500);
        setVisibility('hidden');
        jest.advanceTimersByTime(5000);
        expect(onSeen).not.toHaveBeenCalled();

        setVisibility('visible');
        jest.advanceTimersByTime(999);
        expect(onSeen).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(onSeen).toHaveBeenCalledWith(el);
        tracker.reset();
    });

    test('removed elements stop being observed', () => {
        const tracker = createSeenTracker(jest.fn());
        const el = document.createElement('span');
        document.body.appendChild(el);
        tracker.watch(el);
        el.remove();
        observers[0].fire(el, 0);
        expect(observers[0].targets.has(el)).toBe(false);
        tracker.reset();
    });
});
