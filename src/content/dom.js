// Everything inserted into pages is built with DOM APIs and textContent: page text and LLM
// output are untrusted.
import { SPEAKER_ICON_PATH, TOOLTIP_INNER_STYLES } from './styles.js';
import { getDisplayParts, rubySegments } from '../lib/wordDisplay.js';
import { splitSentences, isKanji } from '../lib/textProcessing.js';

const CONTAINER = 'language-lens-container';
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'CODE', 'PRE', 'KBD', 'SAMP']);
const SVG_NS = 'http://www.w3.org/2000/svg';

let processed = new WeakSet();
const originals = new WeakMap();

export const resetProcessed = () => {
    processed = new WeakSet();
};

const skipElement = el =>
    SKIP_TAGS.has(el.tagName)
    || el.classList.contains(CONTAINER)
    || (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false');

const isElement = n => n?.nodeType === Node.ELEMENT_NODE;
// Inline and boxless (display: contents) elements are part of their block's text: a sentence
// runs through links and emphasis. jsdom reports '' for inline.
const REPLACED = new Set(['BR', 'IMG', 'SVG', 'VIDEO', 'AUDIO', 'IFRAME', 'CANVAS', 'OBJECT', 'EMBED', 'PICTURE', 'MATH', 'BUTTON']);
const inFlow = el => ['inline', '', 'contents'].includes(getComputedStyle(el).display) && !REPLACED.has(el.tagName.toUpperCase());
// Inline code, keys and program output: never sent (they can be keys or tokens), but a
// placeholder keeps the sentence readable, and the element is never changed.
const OPAQUE = new Set(['CODE', 'KBD', 'SAMP']);
export const CODE_PLACEHOLDER = '⟨code⟩';
// Text only screen readers get: sr-only / visually-hidden patterns. Unseen, so never sent,
// and a channel a page could hide instructions to the LLM in.
const SR_ONLY = /(?:^|\s)(?:sr-only|visually-hidden|visuallyhidden|screen-reader-text|screenreader-only|a11y-hidden)(?:\s|$)/;
const visuallyHidden = el => {
    if (SR_ONLY.test(el.className?.baseVal ?? el.className ?? '')) return true;
    const style = getComputedStyle(el);
    if (style.position !== 'absolute' && style.position !== 'fixed') return false;
    const clipped = /rect\(\s*0(px)?[\s,]+0(px)?[\s,]+0(px)?[\s,]+0(px)?\s*\)/.test(style.clip) || /inset\(\s*50%/.test(style.clipPath);
    const tiny = parseFloat(style.width) <= 1 && parseFloat(style.height) <= 1;
    return clipped || tiny;
};
// Footnote markers and exponents: noise in a sentence, and different on every page.
const ASIDE = new Set(['SUP', 'SUB']);

/**
 * The element's unprocessed inline text, as runs: text nodes (and a placeholder string, for inline code)
 * in reading order. Line breaks, blocks, hidden or replaced elements, our own output and
 * text already taken end a run.
 */
const ownRuns = el => {
    const runs = [[]];
    const end = () => {
        if (runs.at(-1).length) runs.push([]);
    };
    const walk = parent => parent.childNodes.forEach(n => {
        if (n.nodeType === Node.TEXT_NODE) {
            if (processed.has(n)) end();
            else runs.at(-1).push(n);
        } else if (isElement(n)) {
            if (ASIDE.has(n.tagName) || visuallyHidden(n)) return;
            if (OPAQUE.has(n.tagName) && inFlow(n)) runs.at(-1).push(CODE_PLACEHOLDER);
            else if (skipElement(n) || !inFlow(n) || getComputedStyle(n).visibility === 'hidden') end();
            else walk(n);
        }
    });
    walk(el);
    return runs.filter(run => run.some(p => typeof p !== 'string' && p.nodeValue.trim()));
};

/**
 * Elements under root with unprocessed text of their own, to be watched until they are in
 * view, plus undisplayed elements, watched until they are shown.
 */
export const textHolders = root => {
    let start = root?.nodeType === Node.TEXT_NODE ? root.parentElement : root;
    // Roots can be nodes added later deep inside editors or code blocks, or our own output.
    for (let el = start; el; el = el.parentElement) {
        if (!isElement(el) || skipElement(el)) return [];
    }
    while (start?.parentElement && inFlow(start)) start = start.parentElement;
    const holders = [];
    const walk = el => {
        if (skipElement(el)) return;
        const style = getComputedStyle(el);
        if (style.display === 'none') {
            holders.push(el);
            return;
        }
        // Hidden-but-laid-out elements would look in view while showing nothing.
        if (style.visibility === 'hidden' || visuallyHidden(el)) return;
        if (!inFlow(el) && ownRuns(el).length) holders.push(el);
        [...el.children].forEach(walk);
    };
    if (start) walk(start);
    return holders;
};

/** The element's own unprocessed inline text as runs (see ownRuns), its nodes now marked processed. */
export const takeText = el => {
    const runs = ownRuns(el);
    runs.flat().forEach(n => typeof n !== 'string' && processed.add(n));
    return runs;
};

/** Whether the element has inline text not taken yet. */
export const hasText = el => ownRuns(el).length > 0;

/** Makes text taken but not rendered available again. */
export const releaseText = nodes => nodes.forEach(n => processed.delete(n));

const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
};

export const displayElement = parts => {
    if (!parts.reading) return document.createTextNode(parts.text ?? '');
    const frag = document.createDocumentFragment();
    rubySegments(parts.base, parts.reading).forEach(({ text, reading }) => {
        if (!reading) {
            frag.appendChild(document.createTextNode(text));
            return;
        }
        const ruby = el('ruby', null, text);
        ruby.appendChild(el('rt', null, reading));
        frag.appendChild(ruby);
    });
    return frag;
};

const speakerIcon = () => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', SPEAKER_ICON_PATH);
    svg.appendChild(path);
    return svg;
};

// word element -> {sentence, surface, offset, reading?}: the English it stands in, and where
// in its container's original text.
const contexts = new WeakMap();
const BLOCK = 'p, li, dd, dt, td, th, blockquote, figcaption, h1, h2, h3, h4, h5, h6, pre, div, article, section, body';
const squash = text => text.replace(/\s+/g, ' ');

/**
 * The English sentence a word element stands in, rebuilt from its whole block: a text node
 * is often only part of a sentence, cut by inline markup. `at` is the word's place in it.
 */
export const wordContext = el => {
    const known = contexts.get(el);
    if (!known) return undefined;
    const container = el.closest(`.${CONTAINER}`);
    const block = container?.parentElement?.closest(BLOCK);
    const { offset, sentence: fallback, ...rest } = known;
    if (!block) return { ...rest, sentence: fallback };
    let text = '';
    let at = null;
    const walk = node => {
        if (node === container) {
            const original = originals.get(node);
            at = text.length + squash(original.slice(0, offset)).length;
            text += squash(original);
        } else if (node.nodeType === Node.TEXT_NODE) {
            text += squash(node.data);
        } else if (node.nodeType === Node.ELEMENT_NODE && !node.matches('rt, script, style')) {
            if (originals.has(node)) text += squash(originals.get(node));
            else node.childNodes.forEach(walk);
        }
    };
    walk(block);
    const around = splitSentences(text).find(s => s.start <= at && at < s.end);
    if (!around) return { ...rest, sentence: fallback };
    return { ...rest, sentence: around.text, at: at - around.start };
};

// Reading the tooltip takes this long; a brush past with the mouse isn't asking.
export const ASK_HOVER_MS = 400;

// The word under the mouse: {item, el, since, answered, ctx}. `since` is null until the pointer
// really moves over it: scrolling brings words under a still pointer, and that isn't asking.
let hovering = null;
let lastPoint = null;
let movedLast = false;

/** Ends the current hover: held long enough and not answered in the tooltip, it was asking. */
export const endHover = () => {
    const h = hovering;
    hovering = null;
    // A word re-rendered away mid-hover never got its mouseleave; the hover is unknowable.
    if (h && h.since !== null && h.el.isConnected && !h.answered && Date.now() - h.since >= ASK_HOVER_MS) h.ctx.onAsk(h.item);
};

// Pages can dispatch events too; only the reader's own may count as asking or answering.
const trusted = fn => e => {
    if (e.isTrusted) fn(e);
};

// Browsers send moves after a scroll with the pointer where it was; only a new place is moving.
const pointerMoved = trusted(e => {
    movedLast = !lastPoint || lastPoint.x !== e.clientX || lastPoint.y !== e.clientY;
    lastPoint = { x: e.clientX, y: e.clientY };
});
if (typeof document !== 'undefined') document.addEventListener('pointermove', pointerMoved, { capture: true, passive: true });

const answerButton = (className, label, title, onClick) => {
    const button = el('button', `language-lens-answer ${className}`, label);
    button.type = 'button';
    button.title = title;
    button.addEventListener('click', trusted(e => {
        e.preventDefault();
        e.stopPropagation();
        if (hovering) hovering.answered = true;
        button.parentNode.querySelectorAll('button').forEach(b => { b.disabled = true; });
        onClick();
    }));
    return button;
};

/** Explains what the page shows: `shown` {native, ruby?}, and the entry when they differ. */
const tooltip = (original, entry, shown, id, sentence, ctx) => {
    const host = el('span', 'language-lens-tooltip');
    const root = host.attachShadow({ mode: 'closed' });
    const style = el('style');
    style.textContent = TOOLTIP_INNER_STYLES;
    const tip = document.createDocumentFragment();
    tip.appendChild(el('span', 'language-lens-tooltip-original', original));
    const item = el('span', 'language-lens-translation-item');
    const reading = el('span', 'language-lens-translation-reading');
    reading.appendChild(displayElement(shown.ruby ? { base: shown.native, reading: shown.ruby } : { text: shown.native }));
    item.appendChild(reading);
    const speak = el('button', 'language-lens-speak-icon');
    speak.type = 'button';
    speak.setAttribute('aria-label', `Say ${shown.native}`);
    speak.title = `Say ${shown.native}`;
    speak.appendChild(speakerIcon());
    speak.addEventListener('click', trusted(e => {
        e.preventDefault();
        e.stopPropagation();
        if (hovering) hovering.answered = true;
        ctx.onSpeak(id, shown.native);
    }));
    item.appendChild(speak);
    tip.appendChild(item);
    if (shown.native !== entry.native) {
        tip.appendChild(el('span', 'language-lens-entry', `← ${entry.native}${entry.ruby ? ` (${entry.ruby})` : ''}`));
        if (shown.note) tip.appendChild(el('span', 'language-lens-note', shown.note));
    }
    const answers = el('span', 'language-lens-answers');
    answers.appendChild(answerButton('language-lens-knew', '✓ got it', 'I knew this word', () => ctx.onKnew(id)));
    answers.appendChild(answerButton('language-lens-wrong', '✗ wrong here', 'The word doesn\'t fit this sentence: show it in English', () => {
        sentence.revert();
        ctx.onWrongHere(id, sentence.text, sentence.fromLlm);
    }));
    tip.appendChild(answers);
    root.append(style, tip);
    return host;
};

/**
 * `id` is the item shown; `form` is the LLM's inflected {native, reading}, and display rules
 * still come from the item. `sentence`: {text, fromLlm, revert()}, the English it sits in.
 */
// word element -> the form it shows, to redraw it when its item's furigana change.
const forms = new WeakMap();
// word element -> its item id; kept off the DOM, where the page could read or forge it.
const itemIds = new WeakMap();
export const itemOf = span => itemIds.get(span);

const displayPart = (span, entry, settings) => {
    const form = forms.get(span);
    const reading = form.fromEntry ? entry.ruby : form.reading;
    const ruby = reading && reading !== form.native ? reading : undefined;
    return displayElement(getDisplayParts({ ...entry, native: form.native, ruby }, settings));
};

/**
 * Redraws the words of `ids` from `items`, keeping their elements: their hover, seen tracking
 * and review context stay. For furigana changes only; anything else needs a re-render.
 */
export const redrawWords = (ids, items, settings) => {
    document.querySelectorAll('.language-lens-word').forEach(span => {
        const id = itemIds.get(span);
        if (!ids.has(id) || !Object.hasOwn(items, id) || !forms.has(span)) return;
        const tip = span.querySelector(':scope > .language-lens-tooltip');
        while (span.firstChild !== tip) span.firstChild.remove();
        span.insertBefore(displayPart(span, items[id], settings), tip);
    });
};

const wordElement = (id, original, form, sentence, ctx) => {
    const entry = ctx.items[id];
    // The segment's own reading, also when the entry has none (whether it shows is the entry's
    // furigana rule). Only a dictionary form's reading is the entry's, so only it is learned.
    const reading = form.reading && form.reading !== form.native ? form.reading : undefined;
    if (reading && !entry.ruby && form.native === entry.native && ![...reading].some(isKanji)) ctx.onReading(id, reading, sentence.text);
    const span = el('span', 'language-lens-word');
    itemIds.set(span, id);
    forms.set(span, form);
    span.appendChild(displayPart(span, entry, ctx.settings));
    span.appendChild(tooltip(original, entry, { native: form.native, ruby: reading, note: form.note }, id, sentence, ctx));
    span.addEventListener('mouseenter', trusted(() => {
        endHover();
        hovering = { item: id, el: span, since: null, answered: false, ctx };
    }));
    span.addEventListener('pointermove', trusted(() => {
        if (hovering?.el === span && hovering.since === null && movedLast) hovering.since = Date.now();
    }));
    span.addEventListener('mouseleave', trusted(() => {
        if (hovering?.el === span) endHover();
    }));
    contexts.set(span, {
        sentence: sentence.text,
        surface: original,
        offset: form.at ?? sentence.offsetOf(original),
        ...(reading && form.native === entry.native ? { reading } : {}),
    });
    ctx.onWord(span, id);
    return span;
};

// group (one per sentence on the page) -> how to put back each of its parts.
const groups = new WeakMap();

// A rewritten sentence is wrapped, per text node it spans, so "wrong here" can put just it back.
const sentenceElement = (piece, english, ctx) => {
    const wrapper = el('span', 'language-lens-sentence');
    const group = piece.group ?? {};
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(() => wrapper.replaceWith(document.createTextNode(english)));
    const sentence = {
        text: piece.sentence ?? english,
        fromLlm: true,
        revert: () => groups.get(group).forEach(revert => revert()),
        offsetOf: surface => piece.start + Math.max(0, english.toLowerCase().indexOf(surface.toLowerCase())),
    };
    const unused = [...(piece.candidates ?? [])];
    piece.segments.forEach(seg => {
        if (seg.t !== undefined) {
            wrapper.appendChild(document.createTextNode(seg.t));
        } else if (seg.g !== undefined) {
            wrapper.appendChild(el('span', 'language-lens-grammar', seg.g));
        } else if (ctx.items[seg.item]) {
            const idx = seg.surface === undefined ? unused.findIndex(c => c.key === seg.w) : -1;
            const original = seg.surface ?? (idx >= 0 ? unused.splice(idx, 1)[0].surface : seg.w);
            wrapper.appendChild(wordElement(seg.item, original, seg, sentence, ctx));
        }
    });
    return wrapper;
};

// The item a local replacement shows: the candidate's first allowed one, else the key's best.
const fallbackItem = ({ key, item }, ctx) => item ?? ctx.words[key]?.item;

// A locally replaced word: "wrong here" puts back the word; the sentence is what gets marked.
const fallbackElement = (piece, text, ctx) => {
    const { surface } = piece.word;
    const id = fallbackItem(piece.word, ctx);
    const entry = ctx.items[id];
    const around = splitSentences(text).find(s => s.start <= piece.start && piece.end <= s.end);
    const sentence = {
        text: piece.sentence ?? around?.text ?? surface,
        fromLlm: false,
        revert: () => span.replaceWith(document.createTextNode(surface)),
        offsetOf: () => piece.start,
    };
    const span = wordElement(id, surface, { native: entry.native, reading: entry.ruby, fromEntry: true }, sentence, ctx);
    return span;
};

// Pages (React and the like) keep references to their text nodes and later remove or rewrite
// them, so a page's node is never moved or replaced: our rendering goes in just before it, and
// the node stays in place, emptied. If the page then removes or rewrites it, ours goes.
const drawnBefore = new WeakMap(); // page text node -> our container
const pageNodes = new WeakMap(); // our container -> page text node

const undraw = node => {
    const container = drawnBefore.get(node);
    drawnBefore.delete(node);
    container?.remove();
};

const guard = new MutationObserver(records => records.forEach(r => {
    // Our own emptying sets '', and restoring forgets the node first.
    if (r.type === 'characterData') {
        if (drawnBefore.has(r.target) && r.target.data !== '') undraw(r.target);
    } else {
        r.removedNodes.forEach(n => drawnBefore.has(n) && undraw(n));
    }
}));

/**
 * Draws a text node's replacement pieces just before it, in a container holding the original
 * text and the pieces
 * ({start, end, segments, candidates} or {start, end, word: {key, item?, surface}}).
 * ctx: {words (key -> best item), items (id -> item), settings, onWord(el, item), onAsk(item),
 *   onKnew(item), onWrongHere(item, sentence, fromLlm), onReading(item, reading, sentence), onSpeak(item, text)}
 */
export const renderNode = (node, pieces, ctx) => {
    // A node with nothing to replace is left alone.
    if (!pieces.length) return null;
    const text = node.nodeValue;
    const container = el('span', CONTAINER);
    let pos = 0;
    [...pieces].sort((a, b) => a.start - b.start).forEach(piece => {
        if (piece.start < pos) return;
        container.appendChild(document.createTextNode(text.slice(pos, piece.start)));
        if (piece.segments) {
            container.appendChild(sentenceElement(piece, text.slice(piece.start, piece.end), ctx));
        } else if (ctx.items[fallbackItem(piece.word, ctx)]) {
            container.appendChild(fallbackElement(piece, text, ctx));
        } else {
            container.appendChild(document.createTextNode(text.slice(piece.start, piece.end)));
        }
        pos = piece.end;
    });
    container.appendChild(document.createTextNode(text.slice(pos)));
    originals.set(container, text);
    node.before(container);
    pageNodes.set(container, node);
    drawnBefore.set(node, container);
    node.data = '';
    guard.observe(node, { characterData: true });
    guard.observe(node.parentNode, { childList: true });
    return container;
};

export const restoreOriginals = root => {
    root.querySelectorAll(`.${CONTAINER}`).forEach(container => {
        const node = pageNodes.get(container);
        if (node && drawnBefore.get(node) === container) {
            drawnBefore.delete(node);
            if (node.data === '') node.data = originals.get(container);
        }
        container.remove();
    });
};
