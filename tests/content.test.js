import { jest } from '@jest/globals';
import { textHolders, takeText, releaseText, renderNode, restoreOriginals, resetProcessed, endHover, wordContext } from '../src/content/dom.js';
import { planNodes, piecesFor } from '../src/content/pipeline.js';
import { createSeenTracker } from '../src/content/seen.js';
import { buildMatcher } from '../src/lib/textProcessing.js';
import { japaneseDictionary } from '../src/lib/defaultDictionaries.js';

const words = {
    eat: { native: '食べる', ruby: 'たべる' },
    cat: { native: '猫', ruby: 'ねこ', useKanji: true },
    you: { native: 'あなた' },
};

// Item ids are the keys here, one item per key.
const ctx = ({ words: byKey = words, ...overrides } = {}) => {
    const items = Object.fromEntries(Object.entries(byKey).map(([key, w]) => [key, { item: key, ...w }]));
    return { words: items, items, ...callbacks(), ...overrides };
};
const callbacks = () => ({
    settings: {},
    onWord: jest.fn(),
    onAsk: jest.fn(),
    onKnew: jest.fn(),
    onWrongHere: jest.fn(),
    onReading: jest.fn(),
    onSpeak: jest.fn(),
});

const collectTextNodes = root => textHolders(root).flatMap(takeText);

const visibleText = el => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.language-lens-tooltip, rt').forEach(n => n.remove());
    return clone.textContent;
};

const setup = (html, rank = () => 0) => {
    document.body.innerHTML = html;
    resetProcessed();
    const nodes = collectTextNodes(document.body);
    return planNodes(nodes, buildMatcher(Object.keys(words)), rank);
};

describe('local fallback', () => {
    // From a real newsletter where the old fallback replaced nearly every match.
    const NEWSLETTER = [
        "I don't know how we get there.",
        'Watch out for the hype.',
        'This could work, but it looks like a trap.',
        'We have no other choice.',
        'That makes sense to me.',
        "I've seen this before.",
        'They will see the new book at school today.',
    ].join(' ');
    const dictionary = {
        ...japaneseDictionary.words,
        know: { native: '知る', ruby: 'しる' },
        watch: { native: '時計', ruby: 'とけい' },
        like: { native: '好き', ruby: 'すき' },
        make: { native: '作る', ruby: 'つくる' },
        look: { native: '見る', ruby: 'みる' },
        hype: { native: '誇大', ruby: 'こだい' },
        trap: { native: '罠', ruby: 'わな' },
        choice: { native: '選択', ruby: 'せんたく' },
    };
    const AMBIGUOUS = `I you he she it we they no not can will would could like work watch make long short well
        right mean kind set run get go come see look take have do be what how why who where when one`.split(/\s+/);

    const fallbackRender = (text, rank) => {
        document.body.innerHTML = `<p>${text}</p>`;
        resetProcessed();
        const { jobs } = planNodes(collectTextNodes(document.body), buildMatcher(Object.keys(dictionary)), rank);
        const c = ctx({ words: dictionary });
        jobs.forEach(job => renderNode(job.node, piecesFor(job, {}), c));
        return c.onWord.mock.calls.map(([, key]) => key);
    };

    test('leaves pronouns and ambiguous words alone and replaces sparingly', () => {
        const replaced = fallbackRender(NEWSLETTER, () => 0);
        replaced.forEach(key => expect(AMBIGUOUS).not.toContain(key));
        expect(replaced.length).toBeLessThanOrEqual(3);
        const p = visibleText(document.querySelector('p'));
        expect(p).toContain("I don't know how we get there.");
        expect(p).toContain('This could work, but it looks like');
    });

    test('is the same on every render and prefers the least-seen word', () => {
        const first = fallbackRender(NEWSLETTER, () => 0);
        expect(fallbackRender(NEWSLETTER, () => 0)).toEqual(first);
        const sentence = 'The hype is a trap.';
        // Find a variant of the sentence that gets a replacement, then flip which word is preferred.
        const text = [0, 1, 2, 3, 4, 5].map(i => `${sentence.slice(0, -1)} ${'!'.repeat(i)}`)
            .find(t => fallbackRender(t, () => 0).length);
        expect(fallbackRender(text, key => ({ hype: 1, trap: 0 })[key])).toEqual(['trap']);
        expect(fallbackRender(text, key => ({ hype: 0, trap: 1 })[key])).toEqual(['hype']);
    });

    test('words that are not eligible are never candidates', () => {
        const { sentences } = setup('<p>Cats eat.</p>', key => (key === 'cat' ? 0 : undefined));
        expect(sentences[0].candidates.map(c => c.key)).toEqual(['cat']);
    });

    test('identical sentences in different nodes are sent once', () => {
        const { jobs, sentences } = setup('<p>I eat.</p><div>I eat.</div>');
        expect(jobs).toHaveLength(2);
        expect(sentences).toHaveLength(1);
    });

    test('renders ruby with DOM elements and the tooltip shows the original', () => {
        document.body.innerHTML = '<p>We eat.</p>';
        const node = document.querySelector('p').firstChild;
        renderNode(node, [{ start: 3, end: 6, word: { key: 'eat', surface: 'eat' } }], ctx());
        const word = document.querySelector('.language-lens-word');
        expect(word.querySelector(':scope > ruby').textContent).toBe('食た');
        expect(visibleText(word)).toBe('食べる');
        expect(word.querySelector('.language-lens-tooltip-original').textContent).toBe('eat');
    });
});

describe('review card context', () => {
    test('a word\'s sentence is the whole sentence of its block, across inline markup and other words', () => {
        document.body.innerHTML = '<p>Cats <i>sleep</i>. Now you can eat in weeks what <b>took</b> years, if you eat. Next.</p>';
        const holders = textHolders(document.body).flatMap(takeText);
        const middle = holders.find(n => n.data.includes('you can eat'));
        const at = middle.data.indexOf('you');
        renderNode(middle, [
            { start: 0, end: middle.data.length, segments: [{ t: '. Now ' }, { w: 'you', item: 'you', native: 'あなた' }, { t: middle.data.slice(at + 3) }], candidates: [{ key: 'you', surface: 'you' }] },
        ], ctx());
        const tail = [...document.querySelector('p').childNodes].find(n => n.nodeType === 3 && n.data.includes('if you eat'));
        renderNode(tail, [{ start: tail.data.indexOf('eat'), end: tail.data.indexOf('eat') + 3, word: { key: 'eat', surface: 'eat' } }], ctx());
        const [you, eat] = document.querySelectorAll('.language-lens-word');
        expect(wordContext(you)).toMatchObject({ sentence: 'Now you can eat in weeks what took years, if you eat.', surface: 'you', at: 4 });
        expect(wordContext(eat)).toMatchObject({ sentence: 'Now you can eat in weeks what took years, if you eat.', surface: 'eat', at: 49 });
    });

    test('a dictionary-form reading from the rewrite comes along', () => {
        document.body.innerHTML = '<p>We learn.</p>';
        renderNode(document.querySelector('p').firstChild, [
            { start: 0, end: 9, segments: [{ t: 'We ' }, { w: 'learn', item: 'learn', native: '学ぶ', reading: 'まなぶ' }, { t: '.' }], candidates: [{ key: 'learn', surface: 'learn' }] },
        ], ctx({ words: { learn: { native: '学ぶ' } } }));
        expect(wordContext(document.querySelector('.language-lens-word'))).toMatchObject({ sentence: 'We learn.', reading: 'まなぶ' });
    });
});

describe('density', () => {
    test('at most 2 candidates per sentence and 4 per node, least-seen first, in text order', () => {
        const rank = key => ({ cat: 0, you: 1, eat: 2 })[key];
        const { sentences, jobs } = setup('<p>You eat cats. You eat cats. You eat cats.</p><p>Cats eat you.</p>', rank);
        const [first, second] = jobs;
        expect(first.parts).toHaveLength(2);
        first.parts.forEach(part => expect(part.candidates.map(c => c.key)).toEqual(['you', 'cat']));
        expect(second.parts[0].candidates.map(c => c.key)).toEqual(['cat', 'you']);
        // Only the selected candidates are offered to the LLM.
        sentences.forEach(s => expect(s.candidates.length).toBeLessThanOrEqual(2));
    });
});


describe('LLM rewrites', () => {
    test('render t, w and g segments; w uses the inflected form', () => {
        const { jobs, sentences } = setup('<p>You ate. The cat sat.</p>');
        const rewrites = {
            [sentences[0].id]: [{ w: 'you', item: 'you', native: 'あなた', reading: '' }, { g: 'は' }, { t: ' ate.' }],
            [sentences[1].id]: [{ t: 'The ' }, { w: 'cat', item: 'cat', native: '猫', reading: 'ねこ' }, { t: ' sat.' }],
        };
        renderNode(jobs[0].node, piecesFor(jobs[0], rewrites), ctx());
        expect(visibleText(document.querySelector('p'))).toBe('あなたは ate. The 猫 sat.');
        expect(document.querySelector('.language-lens-grammar').textContent).toBe('は');
        const originals = [...document.querySelectorAll('.language-lens-tooltip-original')].map(n => n.textContent);
        expect(originals).toEqual(['You', 'cat']);
    });

    test('null rewrite falls back to local replacement for that sentence only', () => {
        const { jobs, sentences } = setup('<p>I eat. The cat sat.</p>');
        jobs[0].parts[0].fallback = sentences[0].candidates[0];
        const rewrites = { [sentences[0].id]: null, [sentences[1].id]: [{ t: 'The cat sat.' }] };
        renderNode(jobs[0].node, piecesFor(jobs[0], rewrites), ctx());
        expect(visibleText(document.querySelector('p'))).toBe('I 食べる. The cat sat.');
    });

    test('page text and LLM output never become markup', () => {
        const { jobs, sentences } = setup('<p>&lt;img src=x onerror=alert(1)&gt; I eat.</p>');
        const evil = '<img src=x onerror=alert(2)>';
        const rewrites = { [sentences[0].id]: [{ t: '<img src=x onerror=alert(1)> I ' }, { w: 'eat', item: 'eat', native: evil, reading: evil }, { t: '.' }] };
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

    test('holders are the elements with text of their own, plus undisplayed ones', () => {
        document.body.innerHTML = '<div><p>I <b>eat</b>.</p><section style="display: none"><p>x</p></section><span> </span></div>';
        resetProcessed();
        expect(textHolders(document.body).map(el => el.tagName)).toEqual(['P', 'B', 'SECTION']);
        const p = document.querySelector('p');
        const taken = takeText(p);
        expect(taken.map(n => n.nodeValue)).toEqual(['I ', '.']);
        expect(takeText(p)).toEqual([]);
        releaseText(taken);
        expect(takeText(p)).toEqual(taken);
    });

    test('text in boxless display: contents wrappers belongs to the nearest boxed ancestor', () => {
        document.body.innerHTML = '<p>I <x-a style="display: contents">eat <x-b style="display: contents">a <i>fish</i></x-b></x-a>.</p>';
        resetProcessed();
        expect(textHolders(document.body).map(el => el.tagName)).toEqual(['P', 'I']);
        const p = document.querySelector('p');
        expect(textHolders(document.querySelector('x-b').firstChild)).toEqual([p, document.querySelector('i')]);
        expect(takeText(p).map(n => n.nodeValue)).toEqual(['I ', 'eat ', 'a ', '.']);
    });

    test('text in hidden boxless wrappers is not taken', () => {
        document.body.innerHTML = '<p>I <x-a style="display: contents; visibility: hidden">secret</x-a>.</p>';
        resetProcessed();
        expect(takeText(document.querySelector('p')).map(n => n.nodeValue)).toEqual(['I ', '.']);
    });

    test('restoreOriginals puts the page text back', () => {
        const { jobs } = setup('<p>I eat fish.</p>');
        renderNode(jobs[0].node, piecesFor(jobs[0], {}), ctx());
        restoreOriginals(document.body);
        expect(document.querySelector('p').innerHTML).toBe('I eat fish.');
    });

    test('wrong here on a rewritten sentence restores only that sentence', () => {
        document.body.innerHTML = '<p>I eat fish. You eat.</p>';
        const c = ctx();
        renderNode(document.querySelector('p').firstChild, [
            { start: 0, end: 11, segments: [{ t: 'I ' }, { w: 'eat', item: 'eat', native: '食べる' }, { t: ' fish.' }], candidates: [{ key: 'eat', surface: 'eat' }] },
            { start: 12, end: 20, segments: [{ t: 'You ' }, { w: 'eat', item: 'eat', native: '食べる' }, { t: '.' }], candidates: [{ key: 'eat', surface: 'eat' }] },
        ], c);
        document.querySelector('.language-lens-wrong').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        expect(visibleText(document.querySelector('p'))).toBe('I eat fish. You 食べる.');
        expect(c.onWrongHere).toHaveBeenCalledWith('eat', 'I eat fish.', true);
        restoreOriginals(document.body);
        expect(document.querySelector('p').innerHTML).toBe('I eat fish. You eat.');
    });

    describe('the tooltip explains the form on the page', () => {
        const people = { people: { native: '人', ruby: 'ひと' } };
        const render = seg => {
            document.body.innerHTML = '<p>Many people.</p>';
            const c = ctx({ words: { ...words, ...people } });
            renderNode(document.querySelector('p').firstChild, [
                { start: 0, end: 12, segments: [{ t: 'Many ' }, { w: 'people', item: 'people', ...seg }, { t: '.' }], candidates: [{ key: 'people', surface: 'people' }] },
            ], c);
            const tip = document.querySelector('.language-lens-tooltip');
            return { c, tip, word: document.querySelector('.language-lens-word') };
        };
        const rubyText = el => [...el.querySelectorAll('ruby')].map(r => `${r.firstChild.textContent}/${r.querySelector('rt').textContent}`);

        test('an inflected form shows itself with its own reading, the entry underneath; speaking says the form', () => {
            const { c, tip, word } = render({ native: '人々', reading: 'ひとびと' });
            expect(rubyText(tip.querySelector('.language-lens-translation-reading'))).toEqual(['人々/ひとびと']);
            expect(tip.querySelector('.language-lens-entry').textContent).toBe('← 人 (ひと)');
            expect(rubyText(word.firstChild.parentNode).slice(0, 1)).toEqual(['人々/ひとびと']);
            tip.querySelector('.language-lens-speak-icon').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
            expect(c.onSpeak).toHaveBeenCalledWith('people', '人々');
        });

        test('a grammar note sits under the entry line, as plain text; no note, no line', () => {
            const { tip } = render({ native: '人々', reading: 'ひとびと', note: '々: plural <b>people</b>' });
            const note = tip.querySelector('.language-lens-entry + .language-lens-note');
            expect(note.textContent).toBe('々: plural <b>people</b>');
            expect(note.children).toHaveLength(0);
            expect(render({ native: '人々', reading: 'ひとびと' }).tip.querySelector('.language-lens-note')).toBeNull();
        });

        test('an entry without a reading gets the segment\'s reading, and learns it from the dictionary form only', () => {
            document.body.innerHTML = '<p>Choose. Chose.</p>';
            const c = ctx({ words: { ...words, choose: { native: '選ぶ' } } });
            const piece = (start, end, seg, t) => ({ start, end, segments: [{ w: 'choose', item: 'choose', ...seg }, { t }], candidates: [{ key: 'choose', surface: 'x' }] });
            renderNode(document.querySelector('p').firstChild, [
                piece(0, 7, { native: '選ぶ', reading: 'えらぶ' }, '.'),
                piece(8, 14, { native: '選んだ', reading: 'えらんだ' }, '.'),
            ], c);
            const [first, second] = document.querySelectorAll('.language-lens-word');
            expect(rubyText(first)).toEqual(['選/えら', '選/えら']);
            expect(rubyText(second)[0]).toBe('選/えら');
            expect(visibleText(second)).toBe('選んだ');
            expect(c.onReading).toHaveBeenCalledTimes(1);
            expect(c.onReading).toHaveBeenCalledWith('choose', 'えらぶ');
        });

        test('a reading with kanji in it is not learned', () => {
            document.body.innerHTML = '<p>Choose.</p>';
            const c = ctx({ words: { ...words, choose: { native: '選ぶ' } } });
            renderNode(document.querySelector('p').firstChild, [
                { start: 0, end: 7, segments: [{ w: 'choose', item: 'choose', native: '選ぶ', reading: '選ぶ' }], candidates: [] },
            ], c);
            expect(c.onReading).not.toHaveBeenCalled();
        });

        test('furigana sit over the kanji only, on the page and in the tooltip', () => {
            document.body.innerHTML = '<p>Good.</p>';
            const c = ctx({ words: { ...words, good: { native: '良い', ruby: 'よい' } } });
            renderNode(document.querySelector('p').firstChild, [
                { start: 0, end: 5, segments: [{ w: 'good', item: 'good', native: '良い', reading: 'よい' }, { t: '.' }], candidates: [] },
            ], c);
            const word = document.querySelector('.language-lens-word');
            expect(rubyText(word)).toEqual(['良/よ', '良/よ']);
            expect(visibleText(document.querySelector('p'))).toBe('良い.');
        });

        test('the dictionary form itself has no entry line', () => {
            const { tip } = render({ native: '人', reading: 'ひと' });
            expect(rubyText(tip.querySelector('.language-lens-translation-reading'))).toEqual(['人/ひと']);
            expect(tip.querySelector('.language-lens-entry')).toBeNull();
        });

        test('a form without a reading of its own shows no furigana', () => {
            const { tip } = render({ native: 'ひとびと', reading: 'ひとびと' });
            expect(tip.querySelector('.language-lens-translation-reading').textContent).toBe('ひとびと');
            expect(tip.querySelector('.language-lens-entry').textContent).toBe('← 人 (ひと)');
        });
    });

    describe('hovering', () => {
        let c;
        let word;
        let x = 0;
        const move = (dx = 1) => word.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, clientX: (x += dx), clientY: 5 }));
        // The pointer comes over the word by moving.
        const enter = () => {
            word.dispatchEvent(new window.MouseEvent('mouseenter'));
            move();
        };
        const leave = () => word.dispatchEvent(new window.MouseEvent('mouseleave'));
        const click = cls => word.querySelector(cls).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        beforeEach(() => {
            jest.useFakeTimers();
            document.body.innerHTML = '<p>I eat.</p>';
            c = ctx();
            renderNode(document.querySelector('p').firstChild, [{ start: 2, end: 5, word: { key: 'eat', surface: 'eat' } }], c);
            word = document.querySelector('.language-lens-word');
        });
        afterEach(() => jest.useRealTimers());

        test('a hover held long enough is asking, counted when it ends', () => {
            enter();
            jest.advanceTimersByTime(399);
            leave();
            expect(c.onAsk).not.toHaveBeenCalled();
            enter();
            jest.advanceTimersByTime(400);
            expect(c.onAsk).not.toHaveBeenCalled();
            leave();
            expect(c.onAsk).toHaveBeenCalledWith('eat');
        });

        test('a word scrolled under a still pointer is not asking, until the pointer moves', () => {
            word.dispatchEvent(new window.MouseEvent('mouseenter'));
            move(0); // synthetic move after a scroll: same place
            jest.advanceTimersByTime(2000);
            leave();
            expect(c.onAsk).not.toHaveBeenCalled();
            word.dispatchEvent(new window.MouseEvent('mouseenter'));
            jest.advanceTimersByTime(1000);
            move();
            jest.advanceTimersByTime(399);
            leave();
            expect(c.onAsk).not.toHaveBeenCalled(); // held 399ms since it armed
            enter();
            jest.advanceTimersByTime(400);
            leave();
            expect(c.onAsk).toHaveBeenCalledTimes(1);
        });

        test('speaking answers the hover', () => {
            enter();
            jest.advanceTimersByTime(2000);
            click('.language-lens-speak-icon');
            expect(c.onSpeak).toHaveBeenCalledWith('eat', '食べる');
            leave();
            expect(c.onAsk).not.toHaveBeenCalled();
        });

        test('answering in the tooltip replaces asking', () => {
            enter();
            jest.advanceTimersByTime(2000);
            click('.language-lens-knew');
            leave();
            expect(c.onKnew).toHaveBeenCalledWith('eat');
            expect(c.onAsk).not.toHaveBeenCalled();
            expect(word.querySelector('.language-lens-knew').disabled).toBe(true);
        });

        test('the answers are one compact row under the word', () => {
            const answers = [...word.querySelectorAll('.language-lens-answer')].map(b => b.textContent);
            expect(answers).toEqual(['✓ got it', '✗ wrong here']);
            expect(word.querySelector('.language-lens-translation-item .language-lens-speak-icon')).not.toBeNull();
        });

        test('wrong here puts the sentence back in English and reports it, without asking', () => {
            enter();
            jest.advanceTimersByTime(1000);
            click('.language-lens-wrong');
            leave();
            expect(document.querySelector('p').textContent).toBe('I eat.');
            expect(document.querySelector('.language-lens-word')).toBeNull();
            expect(c.onWrongHere).toHaveBeenCalledWith('eat', 'I eat.', false);
            expect(c.onAsk).not.toHaveBeenCalled();
        });

        test('a word re-rendered while hovered is forgotten, not counted on the next hover', () => {
            enter();
            jest.advanceTimersByTime(500);
            word.remove();
            renderNode(document.querySelector('p').appendChild(document.createTextNode('I eat.')), [{ start: 2, end: 5, word: { key: 'eat', surface: 'eat' } }], c);
            document.querySelector('.language-lens-word').dispatchEvent(new window.MouseEvent('mouseenter'));
            expect(c.onAsk).not.toHaveBeenCalled();
        });

        test('a hover still held when the page goes away counts', () => {
            enter();
            jest.advanceTimersByTime(500);
            endHover();
            leave();
            expect(c.onAsk).toHaveBeenCalledTimes(1);
        });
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
