import { jest } from '@jest/globals';
import { localDay, isoLocal, fold } from '../src/lib/fsrs.js';
import { dispatchTrusted, trustedClick } from './trusted.js';
import { createActiveTimer, pickReviewWords, showReviewCard, ACTIVE_MS, IDLE_MS } from '../src/content/reviewCard.js';

const MIN = 60000;

describe('active reading time', () => {
    let fired;
    let focused;
    let timer;
    beforeEach(() => {
        jest.useFakeTimers();
        fired = jest.fn();
        focused = true;
        timer = createActiveTimer({ onThreshold: fired, isFocused: () => focused });
    });
    afterEach(() => {
        timer.stop();
        jest.useRealTimers();
    });
    const readFor = ms => {
        for (let t = 0; t < ms; t += MIN) {
dispatchTrusted(document, new Event('scroll'));
            jest.advanceTimersByTime(Math.min(MIN, ms - t));
        }
    };

    test('reaches the threshold after ten active minutes, once', () => {
        expect(ACTIVE_MS).toBe(10 * MIN);
        readFor(9 * MIN);
        expect(fired).not.toHaveBeenCalled();
        readFor(MIN + 2000);
        expect(fired).toHaveBeenCalledTimes(1);
        readFor(20 * MIN);
        expect(fired).toHaveBeenCalledTimes(1);
    });

    test('time without input for two minutes, or unfocused, does not count', () => {
        expect(IDLE_MS).toBe(2 * MIN);
dispatchTrusted(document, new Event('keydown'));
        jest.advanceTimersByTime(30 * MIN); // counts the first two minutes only
        focused = false;
        readFor(30 * MIN);
        expect(fired).not.toHaveBeenCalled();
        focused = true;
        readFor(7 * MIN);
        expect(fired).not.toHaveBeenCalled();
        readFor(MIN + 2000);
        expect(fired).toHaveBeenCalledTimes(1);
    });
});

describe('pickReviewWords', () => {
    const now = new Date(2026, 11, 19, 12).getTime(); // local noon, clear of the 4am rollover
    const today = localDay(isoLocal(new Date(now)));
    const reviewed = (daysAgo, stability, extra = {}) => ({
        stability, last_review: new Date(now - daysAgo * 864e5).toISOString(),
        due: new Date(now + 864e5).toISOString(), reps: 3, ...extra,
    });
    const words = {
        cappedOld: { native: 'a', ...reviewed(20, 30, { capped: true }) },
        cappedFresh: { native: 'b', ...reviewed(1, 30, { capped: true }) },
        hovered: { native: 'c', ...reviewed(5, 3) },
        newToday: { native: 'd', stability: 0.5, last_review: new Date(now - 60e3).toISOString(), reps: 1 },
        neverReviewed: { native: 'e', stability: null, reps: 0 },
        plain: { native: 'f', ...reviewed(5, 3) },
        gradedToday: { native: 'g', ...reviewed(20, 30, { capped: true, queued: { good: today } }) },
        confirmedToday: { native: 'h', stability: 3, last_review: new Date(now - 60e3).toISOString(), reps: 1, confirmed: true },
    };
    const shown = new Map(Object.keys(words).map(k => [k, { sentence: `A sentence with ${k}.`, surface: k }]));

    test('capped first, then hovered here, then new today; least retrievable first; none graded today', () => {
        const picked = pickReviewWords({ shown, words, hovered: new Set(['hovered', 'plain2']), now, today });
        expect(picked.map(p => p.key)).toEqual(['cappedOld', 'cappedFresh', 'hovered', 'neverReviewed', 'newToday']);
        expect(picked[0]).toMatchObject({ key: 'cappedOld', sentence: 'A sentence with cappedOld.', surface: 'cappedOld', word: words.cappedOld });
    });

    test('on real folds, after the page\'s own weak passes and hovers', () => {
        const at = daysAgo => isoLocal(new Date(now - daysAgo * 864e5));
        const state = (events, base) => fold(events.map(([event, daysAgo]) => ({ event, ts: at(daysAgo) })), base);
        const real = {
            confirmedHovered: state([['good', 30], ['good', 10], ['asked', 0.01]]),
            confirmedSeen: state([['good', 30], ['good', 10], ['recognized', 0.01]]),
            brandNew: state([['recognized', 0.01]]),
            // Months of weak passes only, folded into the base.
            weakOnly: state([['recognized', 0.01]], { ...state([['good', 100]]), stability: 40, last_review: at(40), confirmed: false }),
            gradedHere: { ...state([['good', 10], ['good', 0.01]]), queued: { good: today } },
        };
        const here = new Map(Object.keys(real).map(k => [k, { sentence: k }]));
        const picked = pickReviewWords({ shown: here, words: real, hovered: new Set(['confirmedHovered']), now, today });
        expect(real.weakOnly.capped).toBe(true);
        expect(picked.map(p => p.key)).toEqual(['weakOnly', 'confirmedHovered', 'brandNew']);
    });

    test('only words shown on this page, at most five', () => {
        const few = new Map([['plain', { sentence: 's' }], ['cappedOld', { sentence: 's' }]]);
        expect(pickReviewWords({ shown: few, words, hovered: new Set(), now, today }).map(p => p.key)).toEqual(['cappedOld']);
    });
});

describe('the card', () => {
    const items = [
        { key: 'eat', word: { native: '食べる', ruby: 'たべる', keys: ['eat', 'eats'], gloss: 'eat' }, sentence: 'I eat fish.', surface: 'eat' },
        { key: 'cat', word: { native: '猫', ruby: 'ねこ', useKanji: true, keys: ['cat'] }, sentence: 'The cat sat.' },
    ];
    let card;
    let answers;
    let closed;
    beforeEach(() => {
        jest.useFakeTimers();
        document.body.innerHTML = '<p>page</p>';
        answers = [];
        closed = jest.fn();
        card = showReviewCard(items, { settings: {}, onAnswer: (key, grade) => answers.push([key, grade]), onClose: closed });
    });
    afterEach(() => {
        card.close();
        jest.useRealTimers();
    });
    const q = sel => card.root.querySelector(sel);
    const press = key => dispatchTrusted(document, new KeyboardEvent('keydown', { key, bubbles: true }));

    test('lives in a closed shadow root at the end of the page', () => {
        const host = document.body.lastElementChild;
        expect(host.shadowRoot).toBeNull();
        expect(q('.card')).not.toBeNull();
    });

    test('shows the Japanese form only, with furigana per the fade rule; show reveals the meaning and sentence', () => {
        expect(q('.progress').textContent).toBe('1 / 2');
        expect(q('.word').textContent).toBe('食たべる');
        expect(q('.answer').hidden).toBe(true);
        expect(q('.grades').hidden).toBe(true);
        trustedClick(q('.show'));
        expect(q('.answer').hidden).toBe(false);
        expect(q('.gloss').textContent).toBe('eat, eats');
        expect(q('.sentence').textContent).toBe('I eat fish.');
        expect(q('.sentence mark').textContent).toBe('eat');
        expect(q('.grades').hidden).toBe(false);
    });

    test('show always gives the reading, from the item or else from the page', () => {
        card.close();
        card = showReviewCard([
            { key: 'cat', word: { native: '猫', ruby: 'ねこ', useKanji: true }, sentence: 'The cat sat.' },
            { key: 'learn', word: { native: '学ぶ' }, reading: 'まなぶ', sentence: 'We learn.' },
            { key: 'kana', word: { native: 'もう' }, sentence: 'Once more.' },
        ], { onAnswer: () => {} });
        const ruby = () => [...q('.word').querySelectorAll('ruby')].map(r => `${r.firstChild.textContent}/${r.querySelector('rt').textContent}`);
dispatchTrusted(card.root.querySelector('.card'), new Event('pointerenter'));
        expect(ruby()).toEqual([]);
        press(' ');
        expect(ruby()).toEqual(['猫/ねこ']);
        press('2');
        expect(q('.word').textContent).toBe('学ぶ');
        press(' ');
        expect(ruby()).toEqual(['学/まな']);
        press('2');
        press(' ');
        expect(q('.word').textContent).toBe('もう');
    });

    test('the highlight is the occurrence the word stood for', () => {
        card.close();
        card = showReviewCard([{ key: 'eat', word: { native: '食べる' }, sentence: 'You eat, I eat.', surface: 'eat', at: 11 }], { onAnswer: () => {} });
        trustedClick(q('.show'));
        expect(q('.sentence').innerHTML).toBe('You eat, I <mark>eat</mark>.');
    });

    test('keys do nothing until the reader engages with the card, so space still scrolls', () => {
        const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
        dispatchTrusted(document, space);
        press('2');
        expect(space.defaultPrevented).toBe(false);
        expect(q('.answer').hidden).toBe(true);
dispatchTrusted(q('.show'), new FocusEvent('focusin', { bubbles: true }));
        press(' ');
        expect(q('.answer').hidden).toBe(false);
    });

    test('keys: space shows, 1 is again, 2 is good; the last answer says done and fades away', () => {
dispatchTrusted(q('.card'), new Event('pointerenter'));
        press('1');
        expect(answers).toEqual([]); // not before the answer is shown
        press(' ');
        press('2');
        expect(answers).toEqual([['eat', 'good']]);
        expect(q('.progress').textContent).toBe('2 / 2');
        expect(q('.word').textContent).toBe('猫');
        trustedClick(q('.show'));
        trustedClick(q('.again'));
        expect(answers).toEqual([['eat', 'good'], ['cat', 'again']]);
        expect(q('.done').hidden).toBe(false);
        jest.advanceTimersByTime(3000);
        expect(document.body.children).toHaveLength(1);
        expect(closed).toHaveBeenCalledTimes(1);
    });

    test('keys, clicks and engagement the page makes up do nothing', () => {
        q('.card').dispatchEvent(new Event('pointerenter'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        expect(q('.answer').hidden).toBe(true);
        dispatchTrusted(q('.card'), new Event('pointerenter'));
        q('.show').click();
        expect(q('.answer').hidden).toBe(true);
        press(' ');
        q('.good').click();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        q('.close').click();
        expect(answers).toEqual([]);
        expect(closed).not.toHaveBeenCalled();
    });

    test('closing records nothing more', () => {
        trustedClick(q('.show'));
        trustedClick(q('.close'));
        press('2');
        expect(answers).toEqual([]);
        expect(document.body.children).toHaveLength(1);
        expect(closed).toHaveBeenCalledTimes(1);
    });

    test('keys typed into the page\'s fields are left alone, in shadow DOM too', () => {
        const input = document.body.appendChild(document.createElement('input'));
dispatchTrusted(input, new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        const widget = document.body.appendChild(document.createElement('div'));
        const inner = widget.attachShadow({ mode: 'open' }).appendChild(document.createElement('textarea'));
dispatchTrusted(inner, new KeyboardEvent('keydown', { key: ' ', bubbles: true, composed: true }));
        expect(q('.answer').hidden).toBe(true);
    });
});
