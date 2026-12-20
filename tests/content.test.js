import { jest } from '@jest/globals';
import { textHolders, takeText, releaseText, renderNode, restoreOriginals, resetProcessed, endHover, wordContext, redrawWords, itemOf } from '../src/content/dom.js';
import { planRuns, piecesFor } from '../src/content/pipeline.js';
import { createSeenTracker } from '../src/content/seen.js';
import { buildMatcher } from '../src/lib/textProcessing.js';
import { japaneseDictionary } from '../src/lib/defaultDictionaries.js';
import { dispatchTrusted, shadowOf, trustedClick } from './trusted.js';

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

// The tooltip's contents sit in a closed shadow root.
const tipOf = word => shadowOf(word.querySelector('.language-lens-tooltip'));

const collectRuns = root => textHolders(root).flatMap(takeText);
const renderJob = (job, rewrites, c) => piecesFor(job, rewrites).forEach((pieces, node) => renderNode(node, pieces, c));

const visibleText = el => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.language-lens-tooltip, rt').forEach(n => n.remove());
    return clone.textContent;
};

const setup = (html, rank = () => 0) => {
    document.body.innerHTML = html;
    resetProcessed();
    return planRuns(collectRuns(document.body), buildMatcher(Object.keys(words)), rank);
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
        const { jobs } = planRuns(collectRuns(document.body), buildMatcher(Object.keys(dictionary)), rank);
        const c = ctx({ words: dictionary });
        jobs.forEach(job => renderJob(job, {}, c));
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
        expect(tipOf(word).querySelector('.language-lens-tooltip-original').textContent).toBe('eat');
        // The page can't read which word is being learned, or forge one.
        expect(word.attributes).toHaveLength(1);
        expect(itemOf(word)).toBe('eat');
    });
});

describe('redrawing in place', () => {
    test('a word\'s furigana follow its item without replacing the element', () => {
        document.body.innerHTML = '<p>We eat.</p>';
        const c = ctx();
        renderNode(document.querySelector('p').firstChild, [
            { start: 0, end: 7, segments: [{ t: 'We ' }, { w: 'eat', item: 'eat', native: '食べた', reading: 'たべた' }, { t: '.' }], candidates: [{ key: 'eat', surface: 'eat' }] },
        ], c);
        const word = document.querySelector('.language-lens-word');
        expect(word.querySelector(':scope > ruby')).not.toBeNull();
        redrawWords(new Set(['eat']), { ...c.items, eat: { ...c.items.eat, useKanji: true } }, c.settings);
        expect(document.querySelector('.language-lens-word')).toBe(word);
        expect(word.querySelector(':scope > ruby')).toBeNull();
        expect(visibleText(word)).toBe('食べた');
        expect(word.querySelector('.language-lens-tooltip')).not.toBeNull();
    });

    test('a local replacement takes a reading its item has learned', () => {
        document.body.innerHTML = '<p>We learn.</p>';
        const c = ctx({ words: { learn: { native: '学ぶ' } } });
        renderNode(document.querySelector('p').firstChild, [{ start: 3, end: 8, word: { key: 'learn', surface: 'learn' } }], c);
        const word = document.querySelector('.language-lens-word');
        redrawWords(new Set(['learn']), { learn: { ...c.items.learn, ruby: 'まなぶ' } }, c.settings);
        expect(word.querySelector(':scope > ruby').textContent).toBe('学まな');
    });
});

describe('review card context', () => {
    test('a word\'s sentence is the whole sentence of its block, across inline markup and other words', () => {
        document.body.innerHTML = '<p>Cats <i>sleep</i>. Now you can eat in weeks what <b>took</b> years, if you eat. Next.</p>';
        const holders = textHolders(document.body).flatMap(takeText).flat();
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
    test('at most 2 candidates per sentence and 4 per block, least-seen first, in text order', () => {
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
        renderJob(jobs[0], rewrites, ctx());
        expect(visibleText(document.querySelector('p'))).toBe('あなたは ate. The 猫 sat.');
        expect(document.querySelector('.language-lens-grammar').textContent).toBe('は');
        const originals = [...document.querySelectorAll('.language-lens-word')].map(w => tipOf(w).querySelector('.language-lens-tooltip-original').textContent);
        expect(originals).toEqual(['You', 'cat']);
    });

    test('null rewrite falls back to local replacement for that sentence only', () => {
        const { jobs, sentences } = setup('<p>I eat. The cat sat.</p>');
        jobs[0].parts[0].fallback = sentences[0].candidates[0];
        const rewrites = { [sentences[0].id]: null, [sentences[1].id]: [{ t: 'The cat sat.' }] };
        renderJob(jobs[0], rewrites, ctx());
        expect(visibleText(document.querySelector('p'))).toBe('I 食べる. The cat sat.');
    });

    test('page text and LLM output never become markup', () => {
        const { jobs, sentences } = setup('<p>&lt;img src=x onerror=alert(1)&gt; I eat.</p>');
        const evil = '<img src=x onerror=alert(2)>';
        const rewrites = { [sentences[0].id]: [{ t: '<img src=x onerror=alert(1)> I ' }, { w: 'eat', item: 'eat', native: evil, reading: evil }, { t: '.' }] };
        renderJob(jobs[0], rewrites, ctx({ words: { ...words, eat: { native: evil, ruby: evil } } }));
        expect(document.querySelectorAll('img')).toHaveLength(0);
        expect(document.querySelector('p').textContent).toContain('<img src=x onerror=alert(1)>');
    });
});

describe('DOM bookkeeping', () => {
    test('our own output and code are never collected again', () => {
        const { jobs, sentences } = setup('<p>I eat.</p><code>eat()</code><script>eat</script>');
        expect(jobs).toHaveLength(1);
        jobs[0].parts[0].fallback = sentences[0].candidates[0];
        renderJob(jobs[0], { [sentences[0].id]: null }, ctx());
        expect(document.querySelector('.language-lens-word')).not.toBeNull();
        resetProcessed();
        expect(collectRuns(document.body)).toEqual([]);
    });

    test('text added later under editable or code elements is skipped', () => {
        document.body.innerHTML = '<div contenteditable="true"><b>x</b></div><pre><span>x</span></pre>';
        resetProcessed();
        const typed = document.createTextNode('I eat');
        document.querySelector('b').appendChild(typed);
        const code = document.createTextNode('eat()');
        document.querySelector('pre span').appendChild(code);
        expect(collectRuns(typed)).toEqual([]);
        expect(collectRuns(document.querySelector('pre span'))).toEqual([]);
    });

    test('holders are the elements with text of their own, plus undisplayed ones', () => {
        document.body.innerHTML = '<div><p>I <b>eat</b>.<br>Yes.</p><section style="display: none"><p>x</p></section><span> </span></div>';
        resetProcessed();
        expect(textHolders(document.body).map(el => el.tagName)).toEqual(['P', 'SECTION']);
        const p = document.querySelector('p');
        const taken = takeText(p);
        // A line break ends a run.
        expect(taken.map(run => run.map(n => n.nodeValue))).toEqual([['I ', 'eat', '.'], ['Yes.']]);
        expect(takeText(p)).toEqual([]);
        releaseText(taken.flat());
        expect(takeText(p)).toEqual(taken);
    });

    test('text in boxless display: contents wrappers belongs to the nearest boxed ancestor', () => {
        document.body.innerHTML = '<p>I <x-a style="display: contents">eat <x-b style="display: contents">a <i>fish</i></x-b></x-a>.</p>';
        resetProcessed();
        expect(textHolders(document.body).map(el => el.tagName)).toEqual(['P']);
        const p = document.querySelector('p');
        expect(textHolders(document.querySelector('x-b').firstChild)).toEqual([p]);
        expect(takeText(p).flat().map(n => n.nodeValue)).toEqual(['I ', 'eat ', 'a ', 'fish', '.']);
    });

    test('text in hidden boxless wrappers is not taken', () => {
        document.body.innerHTML = '<p>I <x-a style="display: contents; visibility: hidden">secret</x-a>.</p>';
        resetProcessed();
        expect(takeText(document.querySelector('p')).map(run => run.map(n => n.nodeValue))).toEqual([['I '], ['.']]);
    });

    test('restoreOriginals puts the page text back', () => {
        const { jobs } = setup('<p>I eat fish.</p>');
        renderJob(jobs[0], {}, ctx());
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
        trustedClick(tipOf(document.querySelector('.language-lens-word')).querySelector('.language-lens-wrong'));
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
            const tip = tipOf(document.querySelector('.language-lens-word'));
            return { c, tip, word: document.querySelector('.language-lens-word') };
        };
        const rubyText = el => [...el.querySelectorAll('ruby')].map(r => `${r.firstChild.textContent}/${r.querySelector('rt').textContent}`);

        test('an inflected form shows itself with its own reading, the entry underneath; speaking says the form', () => {
            const { c, tip, word } = render({ native: '人々', reading: 'ひとびと' });
            expect(rubyText(tip.querySelector('.language-lens-translation-reading'))).toEqual(['人々/ひとびと']);
            expect(tip.querySelector('.language-lens-entry').textContent).toBe('← 人 (ひと)');
            expect(rubyText(word.firstChild.parentNode).slice(0, 1)).toEqual(['人々/ひとびと']);
            trustedClick(tip.querySelector('.language-lens-speak-icon'));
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
            expect([...rubyText(first), ...rubyText(tipOf(first))]).toEqual(['選/えら', '選/えら']);
            expect(rubyText(second)[0]).toBe('選/えら');
            expect(visibleText(second)).toBe('選んだ');
            expect(c.onReading).toHaveBeenCalledTimes(1);
            expect(c.onReading).toHaveBeenCalledWith('choose', 'えらぶ', 'Choose.');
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
            expect([...rubyText(word), ...rubyText(tipOf(word))]).toEqual(['良/よ', '良/よ']);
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
        const move = (dx = 1) => dispatchTrusted(word, new window.MouseEvent('pointermove', { bubbles: true, clientX: (x += dx), clientY: 5 }));
        // The pointer comes over the word by moving.
        const enter = () => {
            dispatchTrusted(word, new window.MouseEvent('mouseenter'));
            move();
        };
        const leave = () => dispatchTrusted(word, new window.MouseEvent('mouseleave'));
        const click = cls => trustedClick(tipOf(word).querySelector(cls));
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
            dispatchTrusted(word, new window.MouseEvent('mouseenter'));
            move(0); // synthetic move after a scroll: same place
            jest.advanceTimersByTime(2000);
            leave();
            expect(c.onAsk).not.toHaveBeenCalled();
            dispatchTrusted(word, new window.MouseEvent('mouseenter'));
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
            expect(tipOf(word).querySelector('.language-lens-knew').disabled).toBe(true);
        });

        test('the answers are one compact row under the word', () => {
            const answers = [...tipOf(word).querySelectorAll('.language-lens-answer')].map(b => b.textContent);
            expect(answers).toEqual(['✓ got it', '✗ wrong here']);
            const speak = tipOf(word).querySelector('.language-lens-translation-item .language-lens-speak-icon');
            expect(speak.tagName).toBe('BUTTON');
            expect(speak.type).toBe('button');
            expect(speak.getAttribute('aria-label')).toBe('Say 食べる');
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
            dispatchTrusted(document.querySelector('.language-lens-word'), new window.MouseEvent('mouseenter'));
            expect(c.onAsk).not.toHaveBeenCalled();
        });

        test('the tooltip is out of the page\'s reach, and events the page makes up are ignored', () => {
            expect(word.querySelector('.language-lens-tooltip').shadowRoot).toBeNull();
            expect(word.querySelector('.language-lens-knew')).toBeNull();
            const fake = (target, type) => target.dispatchEvent(new window.MouseEvent(type, { bubbles: true, clientX: (x += 1) }));
            fake(word, 'mouseenter');
            fake(word, 'pointermove');
            jest.advanceTimersByTime(1000);
            fake(word, 'mouseleave');
            expect(c.onAsk).not.toHaveBeenCalled();
            ['.language-lens-knew', '.language-lens-wrong', '.language-lens-speak-icon'].forEach(cls => fake(tipOf(word).querySelector(cls), 'click'));
            expect(c.onKnew).not.toHaveBeenCalled();
            expect(c.onWrongHere).not.toHaveBeenCalled();
            expect(c.onSpeak).not.toHaveBeenCalled();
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

describe('sentences across inline markup', () => {
    const lib = { library: { native: '図書館', ruby: 'としょかん' }, book: { native: '本', ruby: 'ほん' }, eat: { native: '食べる', ruby: 'たべる' }, cat: { native: '猫', ruby: 'ねこ' } };
    const plan = (html, keys = Object.keys(lib)) => {
        document.body.innerHTML = html;
        resetProcessed();
        return planRuns(collectRuns(document.body), buildMatcher(keys), () => 0);
    };
    const LINKED = '<p>Last time I went to the <a href="/x">library</a> and saw a <b>good</b> book.</p>';

    test('a block\'s inline text is one run; inline elements are not holders of their own', () => {
        document.body.innerHTML = LINKED;
        resetProcessed();
        expect(textHolders(document.body).map(el => el.tagName)).toEqual(['P']);
        const runs = takeText(document.querySelector('p'));
        expect(runs.map(run => run.map(n => n.nodeValue))).toEqual([['Last time I went to the ', 'library', ' and saw a ', 'good', ' book.']]);
    });

    test('the LLM gets the whole sentence, with candidates in sentence offsets', () => {
        const { sentences, jobs } = plan(LINKED);
        expect(sentences).toHaveLength(1);
        expect(sentences[0].text).toBe('Last time I went to the library and saw a good book.');
        expect(sentences[0].candidates.map(c => [c.key, c.start])).toEqual([['library', 24], ['book', 47]]);
        expect(jobs).toHaveLength(1);
        expect(jobs[0].nodes).toHaveLength(5);
    });

    test('a rewrite renders back across the nodes, keeping links and formatting', () => {
        const { sentences, jobs } = plan(LINKED);
        const a = document.querySelector('a');
        renderJob(jobs[0], { [sentences[0].id]: [
            { t: 'Last time I went to the ' }, { w: 'library', item: 'library', native: '図書館', reading: 'としょかん', c: 0 },
            { t: ' and saw a good ' }, { w: 'book', item: 'book', native: '本', reading: 'ほん', c: 1 }, { t: '.' },
        ] }, ctx({ words: lib }));
        const p = document.querySelector('p');
        expect(visibleText(p)).toBe('Last time I went to the 図書館 and saw a good 本.');
        expect(document.querySelector('a')).toBe(a);
        expect(a.getAttribute('href')).toBe('/x');
        expect(a.querySelector('.language-lens-word')).not.toBeNull();
        expect(p.querySelector('b').textContent).toBe('good');
    });

    describe('pages that keep references to their own nodes (React)', () => {
        const rendered = () => {
            const { sentences, jobs } = plan(LINKED);
            // What a framework holds: every text node of the sentence, and its parent.
            const held = [...document.querySelector('p').childNodes]
                .flatMap(n => (n.nodeType === Node.TEXT_NODE ? [n] : [...n.childNodes]))
                .map(node => ({ node, parent: node.parentNode }));
            renderJob(jobs[0], { [sentences[0].id]: [
                { t: 'Last time I went to the ' }, { w: 'library', item: 'library', native: '図書館', reading: 'としょかん', c: 0 },
                { t: ' and saw a good ' }, { w: 'book', item: 'book', native: '本', reading: 'ほん', c: 1 }, { t: '.' },
            ] }, ctx({ words: lib }));
            return held;
        };
        const settle = () => new Promise(resolve => setTimeout(resolve, 0));

        test('its text nodes stay where they were', () => {
            rendered().forEach(({ node, parent }) => expect(node.parentNode).toBe(parent));
        });

        test('removing one of them works, and takes our rendering of it away', async () => {
            const held = rendered();
            const { node, parent } = held.find(h => h.node.parentNode.tagName === 'A');
            expect(() => parent.removeChild(node)).not.toThrow();
            await settle();
            expect(parent.querySelector('.language-lens-word')).toBeNull();
            expect(parent.textContent).toBe('');
        });

        test('changing one shows the page\'s new text instead of ours', async () => {
            const held = rendered();
            const { node } = held.at(-1); // ' book.'
            node.data = ' magazine.';
            await settle();
            expect(visibleText(document.querySelector('p'))).toBe('Last time I went to the 図書館 and saw a good magazine.');
        });
    });

    test('an identity rewrite leaves every element in place and the text unchanged', () => {
        const { sentences, jobs } = plan(LINKED);
        const before = [...document.querySelectorAll('p *')];
        renderJob(jobs[0], { [sentences[0].id]: [{ t: sentences[0].text }] }, ctx({ words: lib }));
        expect([...document.querySelectorAll('p a, p b')]).toEqual(before);
        expect(visibleText(document.querySelector('p'))).toBe('Last time I went to the library and saw a good book.');
        restoreOriginals(document.body);
        expect(document.querySelector('p').innerHTML).toBe('Last time I went to the <a href="/x">library</a> and saw a <b>good</b> book.');
    });

    test('a dropped "doesn\'t" in another node from the verb is dropped there', () => {
        const { sentences, jobs } = plan('<p>She <i>doesn\'t</i> eat meat.</p>');
        renderJob(jobs[0], { [sentences[0].id]: [{ t: 'She ' }, { w: 'eat', item: 'eat', native: '食べない', reading: 'たべない', c: 0 }, { t: ' meat.' }] }, ctx({ words: lib }));
        expect(visibleText(document.querySelector('p')).replace(/\s+/g, ' ')).toBe('She 食べない meat.');
    });

    test('a sentence in one node renders as the rewrite says, also reordered with grammar after English', () => {
        const { sentences, jobs } = plan('<p>Today I eat fish.</p>', ['eat']);
        renderJob(jobs[0], { [sentences[0].id]: [{ t: 'Today I' }, { g: 'は' }, { t: ' fish ' }, { g: 'を' }, { w: 'eat', item: 'eat', native: '食べる', reading: 'たべる', c: 0 }, { t: '.' }] }, ctx({ words: lib }));
        expect(visibleText(document.querySelector('p'))).toBe('Today Iは fish を食べる.');
    });

    test('footnote markers are left out of the sentence without ending it', () => {
        const { sentences } = plan('<p>Cats eat.<sup><a>[1]</a></sup> We eat <sup>2</sup>fish.</p>', ['eat']);
        expect(sentences.map(s => s.text)).toEqual(['Cats eat.', 'We eat fish.']);
    });

    test.each([
        ['in one node', '<p>Please turn the light off now.</p>'],
        ['across markup', '<p>Please turn the light off <b>now</b>.</p>'],
    ])('a phrasal verb with its object between shows the word at the verb, the object in English, %s', (_, html) => {
        const { sentences, jobs } = plan(html, ['turn off']);
        const [c] = sentences[0].candidates;
        expect(c.surface).toBe('turn the light off');
        renderJob(jobs[0], { [sentences[0].id]: [{ t: 'Please ' }, { w: 'turn off', item: 'turn off', native: '消して', reading: 'けして', c: 0 }, { t: ' the light now.' }] }, ctx({ words: { 'turn off': { native: '消す', ruby: 'けす' } } }));
        expect(visibleText(document.querySelector('p'))).toBe('Please 消して the light now.');
    });

    test('a phrasal verb with its object between is never replaced locally', () => {
        const things = ['light', 'radio', 'fan', 'heater', 'alarm', 'music', 'oven', 'tap', 'engine'];
        const { sentences, jobs } = plan(things.map(t => `<p>Turn the ${t} off.</p>`).join(''), ['turn off']);
        expect(sentences).toHaveLength(things.length);
        expect(jobs.flatMap(job => job.parts).filter(part => part.fallback)).toEqual([]);
    });

    test('a word split by markup stays English', () => {
        expect(plan('<p>The <b>c</b>at sat.</p>').sentences).toEqual([]);
    });

    test('inline code, keys and output are never sent: a placeholder holds their place', () => {
        const { sentences, jobs } = plan('<p>I see the key <code>sk-proj-SECRET123</code> and eat <kbd>Ctrl</kbd> fish <samp>eat</samp>.</p>', ['eat', 'fish']);
        expect(sentences[0].text).toBe('I see the key ⟨code⟩ and eat ⟨code⟩ fish ⟨code⟩.');
        expect(sentences[0].candidates.map(c => c.surface)).toEqual(['eat', 'fish']);
        renderJob(jobs[0], { [sentences[0].id]: [{ t: 'I see the key ⟨code⟩ and ' }, { w: 'eat', item: 'eat', native: '食べる', reading: '', c: 0 }, { t: ' ⟨code⟩ fish ⟨code⟩.' }] }, ctx({ words: lib }));
        expect(visibleText(document.querySelector('p'))).toBe('I see the key sk-proj-SECRET123 and 食べる Ctrl fish eat.');
    });

    test.each([
        ['an sr-only class', '<span class="sr-only">eat cats</span>'],
        ['a visually-hidden class', '<span class="visually-hidden">eat cats</span>'],
        ['clipping', '<span style="position:absolute;clip:rect(0 0 0 0);width:1px;height:1px;overflow:hidden">eat cats</span>'],
        ['a one-pixel box', '<span style="position:absolute;width:1px;height:1px;overflow:hidden">eat cats</span>'],
    ])('text hidden for screen readers only (%s) is never sent', (_, hidden) => {
        const { sentences } = plan(`<p>I eat fish.${hidden}</p><div class="sr-only"><p>We eat cats.</p></div>`, ['eat', 'fish', 'cat']);
        expect(sentences.map(s => s.text)).toEqual(['I eat fish.']);
    });

    test('"wrong here" puts every node of the sentence back and reports the sentence the matcher saw', () => {
        const { sentences, jobs } = plan(LINKED);
        const c = ctx({ words: lib });
        renderJob(jobs[0], { [sentences[0].id]: [
            { t: 'Last time I went to the ' }, { w: 'library', item: 'library', native: '図書館', reading: 'としょかん', c: 0 },
            { t: ' and saw a good ' }, { w: 'book', item: 'book', native: '本', reading: 'ほん', c: 1 }, { t: '.' },
        ] }, c);
        trustedClick(tipOf(document.querySelectorAll('.language-lens-word')[1]).querySelector('.language-lens-wrong'));
        const p = document.querySelector('p');
        expect(visibleText(p)).toBe('Last time I went to the library and saw a good book.');
        expect(p.querySelector('.language-lens-word')).toBeNull();
        expect(c.onWrongHere).toHaveBeenCalledWith('book', 'Last time I went to the library and saw a good book.', true);
    });

    test('a sentence ending the node is drawn once, with nothing of the English left over', () => {
        const { sentences, jobs } = plan('<p>So many people came.</p>', ['people']);
        renderJob(jobs[0], { [sentences[0].id]: [{ t: 'So many ' }, { w: 'people', item: 'people', native: '人々', reading: 'ひとびと', c: 0 }, { t: ' came.' }] }, ctx({ words: { ...lib, people: { native: '人', ruby: 'ひと' } } }));
        expect(visibleText(document.querySelector('p'))).toBe('So many 人々 came.');
    });

    test('a fallback word in a run reports the whole sentence', () => {
        const { sentences, jobs } = plan('<p>We <i>really</i> eat fish.</p>', ['eat']);
        jobs[0].parts[0].fallback = sentences[0].candidates[0];
        const c = ctx({ words: lib });
        renderJob(jobs[0], {}, c);
        trustedClick(tipOf(document.querySelector('.language-lens-word')).querySelector('.language-lens-wrong'));
        expect(c.onWrongHere).toHaveBeenCalledWith('eat', 'We really eat fish.', false);
    });

    test('the density budget covers the whole block, not each node', () => {
        const html = `<p>${Array.from({ length: 4 }, () => 'I eat <a>cats</a>.').join(' ')}</p>`;
        const { jobs } = plan(html, ['eat', 'cat']);
        expect(jobs[0].parts.flatMap(part => part.candidates)).toHaveLength(4);
    });

    test('text added to an already rendered block is taken on its own; our containers never are', () => {
        const { sentences, jobs } = plan('<p>I eat <a>fish</a>.</p>', ['eat']);
        renderJob(jobs[0], { [sentences[0].id]: [{ t: 'I ' }, { w: 'eat', item: 'eat', native: '食べる', reading: '', c: 0 }, { t: ' fish.' }] }, ctx({ words: lib }));
        const p = document.querySelector('p');
        expect(textHolders(p.querySelector('.language-lens-container'))).toEqual([]);
        const added = p.appendChild(document.createTextNode(' Cats eat too.'));
        expect(textHolders(added)).toEqual([p]);
        expect(takeText(p)).toEqual([[added]]);
    });
});

