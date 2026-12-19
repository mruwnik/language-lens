// End-of-reading review: after ten minutes of active reading, a small card asks for explicit
// recall of a few words this page showed. Weak passes alone say little; this asks.
import { retrievability, localDay, isoLocal } from '../lib/fsrs.js';
import { getDisplayParts } from '../lib/wordDisplay.js';
import { displayElement } from './dom.js';

export const ACTIVE_MS = 10 * 60000;
export const IDLE_MS = 2 * 60000;
export const MIN_WORDS = 3;
export const MAX_WORDS = 5;
const TICK_MS = 1000;
const FADE_MS = 1500;
const INPUT_EVENTS = ['pointerdown', 'pointermove', 'wheel', 'scroll', 'keydown', 'touchstart'];
const GRADES = new Set(['again', 'hard', 'good', 'easy', 'used', 'known']);

/**
 * Counts reading time: the tab visible, the window focused, and some input in the last
 * IDLE_MS. Calls onThreshold once at ACTIVE_MS.
 */
export const createActiveTimer = ({ onThreshold, thresholdMs = ACTIVE_MS, isFocused = () => document.hasFocus() }) => {
    let total = 0;
    let lastInput = Date.now();
    let last = Date.now();
    const onInput = e => {
        if (e.isTrusted) lastInput = Date.now();
    };
    INPUT_EVENTS.forEach(type => document.addEventListener(type, onInput, { capture: true, passive: true }));
    const stop = () => {
        clearInterval(interval);
        INPUT_EVENTS.forEach(type => document.removeEventListener(type, onInput, { capture: true }));
    };
    const interval = setInterval(() => {
        const now = Date.now();
        // Only time up to IDLE_MS after the last input counts.
        const activeUntil = Math.min(now, lastInput + IDLE_MS);
        if (document.visibilityState === 'visible' && isFocused() && activeUntil > last) total += activeUntil - last;
        last = now;
        if (total >= thresholdMs) {
            stop();
            onThreshold();
        }
    }, TICK_MS);
    return { stop };
};

const dayOf = iso => localDay(isoLocal(new Date(iso)));

// From the item's own queue: last_review moves with today's weak passes and hovers too.
const gradedToday = (word, today) => Object.entries(word.queued ?? {}).some(([event, day]) => GRADES.has(event) && day === today);

const newToday = (word, today) => word.stability == null || ((word.reps ?? 0) <= 1 && dayOf(word.last_review) === today);

/**
 * Up to MAX_WORDS of the words this page showed (`shown`: key -> {sentence, surface}): capped
 * items, then ones hovered here, then ones new today; least retrievable first in each group.
 * Words already graded explicitly today are left out.
 */
export const pickReviewWords = ({ shown, words, hovered, now = Date.now(), today = localDay(isoLocal(new Date(now))) }) => {
    const group = (key, word) => {
        if (word.capped) return 0;
        if (hovered.has(key)) return 1;
        if (newToday(word, today)) return 2;
        return null;
    };
    return [...shown]
        .filter(([key]) => Object.hasOwn(words, key))
        .map(([key, seen]) => ({ key, word: words[key], ...seen }))
        .filter(({ key, word }) => group(key, word) !== null && !gradedToday(word, today))
        .sort((a, b) => group(a.key, a.word) - group(b.key, b.word)
            || (retrievability(a.word, now) ?? 0) - (retrievability(b.word, now) ?? 0))
        .slice(0, MAX_WORDS);
};

const STYLES = `
:host { all: initial; }
.card {
    position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
    width: 260px; box-sizing: border-box; padding: 12px 14px;
    background: #fff; color: #222; border: 1px solid #ccc; border-radius: 8px;
    box-shadow: 0 4px 16px rgba(0,0,0,0.15);
    font: 14px/1.4 system-ui, sans-serif;
    transition: opacity ${FADE_MS}ms;
}
.card.fading { opacity: 0; }
.card { user-select: none; -webkit-user-select: none; }
.sentence { user-select: text; -webkit-user-select: text; }
.head { display: flex; align-items: center; gap: 8px; color: #666; font-size: 12px; }
.title { flex: 1; }
.close { all: unset; cursor: pointer; font-size: 16px; line-height: 1; padding: 0 2px; color: #888; }
.close:hover { color: #222; }
.word { font-size: 32px; text-align: center; margin: 10px 0 8px; white-space: nowrap; }
.word rt { font-size: 0.45em; color: #555; }
.word ruby { ruby-align: center; }
.answer { text-align: center; margin-bottom: 8px; }
.gloss { font-weight: 600; }
.note { color: #666; font-size: 12px; }
.sentence { color: #444; font-size: 13px; font-style: italic; margin-top: 4px; }
mark { background: #fff3b0; color: inherit; font-style: normal; }
.row { display: flex; gap: 8px; justify-content: center; }
button.act {
    font: 13px system-ui, sans-serif; padding: 4px 12px; border-radius: 4px; cursor: pointer;
    border: 1px solid #ccc; background: #f7f7f7; color: #222;
}
button.act:hover { background: #e8f0fe; }
.again { border-color: #e0a0a0; }
.good { border-color: #9cc79c; }
kbd { font-size: 10px; color: #888; margin-left: 4px; }
.done { text-align: center; color: #2a7a2a; margin: 8px 0; }
[hidden] { display: none !important; }
`;

const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
};

const button = (className, label, key) => {
    const b = make('button', `act ${className}`, label);
    b.type = 'button';
    if (key) b.appendChild(make('kbd', null, key));
    return b;
};

/** The sentence as text, with the replaced English word marked. */
const sentenceNode = ({ sentence, surface, key, word, at }) => {
    const node = make('div', 'sentence');
    const lower = sentence.toLowerCase();
    const placed = surface && sentence.slice(at, at + surface.length).toLowerCase() === surface.toLowerCase();
    const needle = placed ? surface : [surface, key, ...(word.keys ?? [])].filter(Boolean)
        .find(candidate => lower.includes(candidate.toLowerCase()));
    if (!needle) {
        node.textContent = sentence;
        return node;
    }
    const from = placed ? at : lower.indexOf(needle.toLowerCase());
    node.append(sentence.slice(0, from), make('mark', null, sentence.slice(from, from + needle.length)), sentence.slice(from + needle.length));
    return node;
};

const isTyping = target => typeof target?.closest === 'function'
    && (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null);

/**
 * Shows the card for `items` ({key, word, sentence, surface}). onAnswer(key, 'again' | 'good')
 * for each word answered; onClose() once, however it ends. Returns {root, close}; the root
 * is the closed shadow root, for tests.
 */
export const showReviewCard = (items, { settings = {}, onAnswer, onClose }) => {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const style = make('style', null, STYLES);
    const card = make('div', 'card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Review words from this page');

    const progress = make('span', 'progress');
    const close = make('button', 'close', '×');
    close.type = 'button';
    close.title = 'Close';
    const head = make('div', 'head');
    head.append(make('span', 'title', 'Review'), progress, close);

    const word = make('div', 'word');
    const answer = make('div', 'answer');
    const show = button('show', 'show', 'space');
    const showRow = make('div', 'row');
    showRow.append(show);
    const again = button('again', 'Again', '1');
    const good = button('good', 'Good', '2');
    const grades = make('div', 'row grades');
    grades.append(again, good);
    const done = make('div', 'done', 'done');
    card.append(head, word, answer, showRow, grades, done);
    root.append(style, card);

    let index = 0;
    let revealed = false;
    let finished = false;
    // Keys only once the reader has turned to the card: space must keep scrolling the page.
    let engaged = false;

    const render = () => {
        const item = items[index];
        progress.textContent = `${index + 1} / ${items.length}`;
        word.replaceChildren(displayElement(getDisplayParts(item.word, settings)));
        const keys = (item.word.keys ?? [item.key]).join(', ');
        answer.replaceChildren(make('div', 'gloss', keys));
        const gloss = item.word.gloss;
        if (gloss && gloss !== keys && !(item.word.keys ?? []).includes(gloss)) answer.appendChild(make('div', 'note', gloss));
        if (item.sentence) answer.appendChild(sentenceNode(item));
        revealed = false;
        answer.hidden = true;
        grades.hidden = true;
        showRow.hidden = false;
        done.hidden = true;
    };

    const end = () => {
        if (finished) return;
        finished = true;
        document.removeEventListener('keydown', onKey, true);
        host.remove();
        onClose?.();
    };

    // Revealed, the reading always shows, whatever the furigana rule hid on the front.
    const reveal = () => {
        if (finished || revealed) return;
        revealed = true;
        const { word: item, reading: fromPage } = items[index];
        const reading = item.ruby || fromPage;
        word.replaceChildren(displayElement(reading ? { base: item.native, reading } : { text: item.native }));
        answer.hidden = false;
        grades.hidden = false;
        showRow.hidden = true;
    };

    const grade = value => {
        if (finished || !revealed) return;
        onAnswer(items[index].key, value);
        index++;
        if (index < items.length) {
            render();
            return;
        }
        [word, answer, showRow, grades].forEach(n => { n.hidden = true; });
        done.hidden = false;
        document.removeEventListener('keydown', onKey, true);
        card.classList.add('fading');
        setTimeout(end, FADE_MS);
    };

    const onKey = e => {
        if (!e.isTrusted || !engaged || isTyping(e.composedPath()[0]) || e.ctrlKey || e.metaKey || e.altKey) return;
        const action = { ' ': reveal, 1: () => grade('again'), 2: () => grade('good') }[e.key];
        if (!action) return;
        if (e.key === ' ' && revealed) return;
        e.preventDefault();
        action();
    };

    // The page can dispatch events too: only the reader's own engage, reveal or grade.
    const on = (target, type, fn) => target.addEventListener(type, e => e.isTrusted && fn());
    ['pointerenter', 'focusin', 'click'].forEach(type => on(card, type, () => { engaged = true; }));
    on(show, 'click', reveal);
    on(again, 'click', () => grade('again'));
    on(good, 'click', () => grade('good'));
    on(close, 'click', end);
    document.addEventListener('keydown', onKey, true);

    render();
    document.body.appendChild(host);
    return { root, close: end };
};
