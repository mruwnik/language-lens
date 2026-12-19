// Everything inserted into pages is built with DOM APIs and textContent: page text and LLM
// output are untrusted.
import { SPEAKER_ICON_PATH } from './styles.js';
import { isNearViewport } from '../lib/utils.js';
import { getDisplayParts } from '../lib/wordDisplay.js';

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

/**
 * Unprocessed text nodes under root that are near the viewport; returned nodes are marked
 * processed. Elements holding text that is far away or not displayed go to `defer(el)`,
 * to be collected again once they come near.
 */
export const collectTextNodes = (root, defer = () => {}) => {
    // Roots can be nodes added later deep inside editors or code blocks.
    for (let el = root?.nodeType === Node.TEXT_NODE ? root.parentElement : root; el; el = el.parentElement) {
        if (skipElement(el)) return [];
    }
    return root ? collect(root, [], defer) : [];
};

const collect = (root, nodes, defer) => {
    if (processed.has(root)) return nodes;
    if (root.nodeType === Node.TEXT_NODE) {
        if (!root.nodeValue.trim() || !root.parentElement) return nodes;
        if (isNearViewport(root.parentElement)) {
            nodes.push(root);
            processed.add(root);
        } else {
            defer(root.parentElement);
        }
    } else if (root.nodeType === Node.ELEMENT_NODE) {
        if (skipElement(root)) return nodes;
        const style = getComputedStyle(root);
        // Hidden-but-laid-out elements would intersect at once and loop, so only wait on display.
        if (style.display === 'none') defer(root);
        else if (style.visibility !== 'hidden') root.childNodes.forEach(child => collect(child, nodes, defer));
    }
    return nodes;
};

const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
};

const displayElement = parts => {
    if (!parts.reading) return document.createTextNode(parts.text ?? '');
    const ruby = el('ruby', null, parts.base);
    ruby.appendChild(el('rt', null, parts.reading));
    return ruby;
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

const tooltip = (original, entry, spoken, key, ctx) => {
    const tip = el('span', 'language-lens-tooltip');
    tip.appendChild(el('span', 'language-lens-tooltip-original', original));
    const item = el('span', 'language-lens-translation-item');
    const reading = el('span', 'language-lens-translation-reading');
    reading.appendChild(displayElement(entry.ruby ? { base: entry.native, reading: entry.ruby } : { text: entry.native }));
    item.appendChild(reading);
    const speak = el('span', 'language-lens-speak-icon');
    speak.appendChild(speakerIcon());
    speak.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        ctx.onSpeak(key, spoken);
    });
    item.appendChild(speak);
    tip.appendChild(item);
    return tip;
};

/** `form` is the LLM's inflected {native, reading}; display rules still come from the entry. */
const wordElement = (key, original, form, ctx) => {
    const entry = ctx.words[key];
    const reading = form.reading && form.reading !== form.native && entry.ruby ? form.reading : undefined;
    const shown = { ...entry, native: form.native, ruby: reading };
    const span = el('span', 'language-lens-word');
    span.dataset.key = key;
    span.appendChild(displayElement(getDisplayParts(shown, ctx.settings)));
    span.appendChild(tooltip(original, entry, form.native, key, ctx));
    span.addEventListener('mouseenter', () => ctx.onHover(key));
    ctx.onWord(span, key);
    return span;
};

const appendSegments = (container, piece, ctx) => {
    const unused = [...piece.candidates];
    piece.segments.forEach(seg => {
        if (seg.t !== undefined) {
            container.appendChild(document.createTextNode(seg.t));
        } else if (seg.g !== undefined) {
            container.appendChild(el('span', 'language-lens-grammar', seg.g));
        } else if (ctx.words[seg.w]) {
            const idx = unused.findIndex(c => c.key === seg.w);
            const original = idx >= 0 ? unused.splice(idx, 1)[0].surface : seg.w;
            container.appendChild(wordElement(seg.w, original, seg, ctx));
        }
    });
};

/**
 * Replaces a text node with a container holding the original text and replacement pieces
 * ({start, end, segments, candidates} or {start, end, word: {key, surface}}).
 * ctx: {words, settings, onWord(el, key), onHover(key), onSpeak(key, text)}
 */
export const renderNode = (node, pieces, ctx) => {
    const text = node.nodeValue;
    const container = el('span', CONTAINER);
    let pos = 0;
    [...pieces].sort((a, b) => a.start - b.start).forEach(piece => {
        if (piece.start < pos) return;
        container.appendChild(document.createTextNode(text.slice(pos, piece.start)));
        if (piece.segments) {
            appendSegments(container, piece, ctx);
        } else if (ctx.words[piece.word.key]) {
            const entry = ctx.words[piece.word.key];
            container.appendChild(wordElement(piece.word.key, piece.word.surface, { native: entry.native, reading: entry.ruby }, ctx));
        } else {
            container.appendChild(document.createTextNode(text.slice(piece.start, piece.end)));
        }
        pos = piece.end;
    });
    container.appendChild(document.createTextNode(text.slice(pos)));
    originals.set(container, text);
    node.replaceWith(container);
    return container;
};

export const restoreOriginals = root => {
    root.querySelectorAll(`.${CONTAINER}`).forEach(container => {
        if (originals.has(container)) container.replaceWith(document.createTextNode(originals.get(container)));
    });
};
