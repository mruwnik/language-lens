import { splitSentences } from '../lib/textProcessing.js';

// How much of a page may change. Until spaced repetition decides what is due, this keeps
// pages readable; `rank` (from vocab.js) decides which words get the places.
export const DENSITY = {
    perSentence: 2,
    perBlock: 4,
    // Without the LLM: one word in about one sentence of three.
    fallbackSentencesPerWord: 3,
};

// English words whose dictionary sense is rarely the one in running text ("watch out",
// "could work", "looks like"). Without the LLM to check the sense, they stay English.
const AMBIGUOUS = new Set(`
    i you he she it we they no not can will would could like work watch make long short well
    right mean kind set run get go come see look take have do be what how why who where when one
`.split(/\s+/).filter(Boolean));

const ids = (() => {
    let counter = 0;
    return () => `s${++counter}`;
})();

const hash = text => [...text].reduce((h, ch) => (h * 31 + ch.codePointAt(0)) | 0, 7);

const byRank = rank => (a, b) => rank(a.key) - rank(b.key) || a.start - b.start;

/** The best `limit` eligible candidates, in text order. */
const select = (candidates, limit, rank) => candidates
    .filter(c => rank(c.key) !== undefined)
    .sort(byRank(rank))
    .slice(0, limit)
    .sort((a, b) => a.start - b.start);

// Chosen from the text, so re-renders replace the same word.
const fallbackFor = (sentence, rank) => {
    if (Math.abs(hash(sentence.text)) % DENSITY.fallbackSentencesPerWord !== 0) return null;
    return sentence.candidates
        // A separated phrasal verb would swallow its object.
        .filter(c => !AMBIGUOUS.has(c.key.toLowerCase()) && !c.inner)
        .sort(byRank(rank))[0] ?? null;
};

const isNode = piece => typeof piece !== 'string';

/**
 * A run's text as one string with whitespace squashed, and where each of its characters came
 * from: `at[i]` = {piece, offset} into the run's pieces (text nodes, or strings for inline code).
 */
const flatten = run => {
    let text = '';
    const at = [];
    run.forEach((piece, index) => {
        const raw = isNode(piece) ? piece.nodeValue : piece;
        for (let offset = 0; offset < raw.length; offset++) {
            const space = /\s/.test(raw[offset]);
            if (space && (!text || text.endsWith(' '))) continue;
            text += space ? ' ' : raw[offset];
            at.push({ piece: index, offset });
        }
    });
    return { text, at };
};

/**
 * Picks vocabulary candidates per sentence in each run (a block's inline text, in order),
 * within DENSITY. `rank(key)` orders eligible words (lower first) and is undefined for words
 * not to show. A candidate that crosses markup or sits in inline code stays English.
 * @returns {{jobs: {run, nodes, texts, at, parts: {id, text, start, end, candidates, fallback, group}[]}[], sentences: {id, text, candidates}[]}}
 *   Sentences are deduplicated by text and candidates; candidate offsets are relative to the
 *   sentence. `fallback` is the one candidate to replace locally if the sentence gets no rewrite.
 */
export const planRuns = (runs, matcher, rank) => {
    const known = new Map();
    const jobs = [];
    runs.forEach(run => {
        const { text, at } = flatten(run);
        const all = splitSentences(text);
        const maxFallbacks = Math.ceil(all.length / DENSITY.fallbackSentencesPerWord);
        let budget = DENSITY.perBlock;
        let fallbacks = 0;
        const parts = [];
        all.forEach(s => {
            if (budget <= 0) return;
            const placeable = matcher(s.text).filter(c => {
                const first = at[s.start + c.start].piece;
                return isNode(run[first]) && at.slice(s.start + c.start, s.start + c.end).every(a => a.piece === first);
            });
            const signature = `${s.text}\u0000${placeable.map(c => c.start).join(',')}`;
            let sentence = known.get(signature);
            if (!sentence) {
                const candidates = select(placeable, Math.min(DENSITY.perSentence, budget), rank);
                if (!candidates.length) return;
                sentence = { id: ids(), text: s.text, candidates };
                sentence.fallback = fallbackFor(sentence, rank);
                known.set(signature, sentence);
            }
            budget -= sentence.candidates.length;
            const fallback = fallbacks < maxFallbacks ? sentence.fallback : null;
            if (fallback) fallbacks++;
            parts.push({ id: sentence.id, text: s.text, start: s.start, end: s.end, candidates: sentence.candidates, fallback, group: {} });
        });
        const nodes = run.filter(isNode);
        if (parts.length) jobs.push({ run, nodes, texts: nodes.map(n => n.nodeValue), at, parts });
    });
    return {
        jobs,
        sentences: [...known.values()].map(({ id, text, candidates }) => ({ id, text, candidates })),
    };
};

const bare = s => s.replace(/\s+/g, '').toLowerCase();
const WORD = /[\p{L}\p{N}'’]+/gu;

/**
 * What the English between two replaced words became, as edits of the original [a, b):
 * kept as is, some words dropped (an auxiliary the Japanese form expresses), or replaced.
 */
const gapEdits = (text, a, b, written) => {
    const gap = text.slice(a, b);
    if (bare(gap) === bare(written)) return a < b ? [{ kind: 'keep', start: a, end: b }] : [];
    const words = [...gap.matchAll(WORD)];
    const wanted = (written.match(WORD) ?? []).map(w => w.toLowerCase());
    const kept = new Set();
    let i = 0;
    for (const w of wanted) {
        while (i < words.length && words[i][0].toLowerCase() !== w) i++;
        if (i === words.length) return [{ kind: 'replace', start: a, end: b, text: written }];
        kept.add(i++);
    }
    // A dropped word takes the space after it (or before it, at the end).
    const drops = words.map((w, j) => [w, j]).filter(([, j]) => !kept.has(j)).map(([w]) => {
        let start = a + w.index;
        let end = start + w[0].length;
        if (/\s/.test(text[end] ?? '') && end < b) end++;
        else if (/\s/.test(text[start - 1] ?? '') && start > a) start--;
        return { kind: 'drop', start, end };
    });
    let rest = '';
    let pos = a;
    drops.forEach(d => {
        rest += text.slice(pos, d.start);
        pos = d.end;
    });
    rest += text.slice(pos, b);
    if (bare(rest) !== bare(written)) return [{ kind: 'replace', start: a, end: b, text: written }];
    return drops;
};

/**
 * A rewrite as edits of the sentence's own text: each w at its candidate (`c`, from the
 * validator), and what happened to the English between. null if the segments can't be placed.
 */
const editsFor = (part, segments) => {
    const edits = [];
    const used = new Set();
    let pos = 0;
    let written = '';
    const gap = end => {
        edits.push(...gapEdits(part.text, pos, end, written));
        written = '';
    };
    for (const seg of segments) {
        if (seg.t !== undefined) {
            written += seg.t;
        } else if (seg.g !== undefined) {
            // Grammar can only be placed right after a word or at the start.
            if (written) return null;
            edits.push({ kind: 'insert', start: pos, end: pos, seg });
        } else {
            const index = Number.isInteger(seg.c) ? seg.c : part.candidates.findIndex((c, i) => !used.has(i) && c.key === seg.w);
            const c = part.candidates[index];
            if (!c || used.has(index) || c.start < pos) return null;
            used.add(index);
            gap(c.start);
            // A separated phrasal verb's word takes the verb's place; its particle is dropped
            // with the English after it.
            const end = c.inner ? c.start + part.text.slice(c.start, c.inner.start).trimEnd().length : c.end;
            edits.push({ kind: 'word', start: c.start, end, seg, surface: c.surface });
            pos = end;
        }
    }
    gap(part.text.length);
    return edits;
};

/** Node-local ranges of a sentence span, per run piece. */
const rangesOf = (job, part, start, end) => {
    const ranges = new Map();
    for (let i = start; i < end; i++) {
        const { piece, offset } = job.at[part.start + i];
        const r = ranges.get(piece);
        ranges.set(piece, r ? [r[0], offset + 1] : [offset, offset + 1]);
    }
    return ranges;
};

// A point in the sentence, as a place in a node: after the character before it.
const pointOf = (job, part, at) => {
    const i = part.start + Math.max(0, at - 1);
    return { piece: job.at[i].piece, offset: job.at[i].offset + (at > 0 ? 1 : 0) };
};

/** Per-node pieces for one sentence, or null if its edits cross markup where they can't. */
const projectSentence = (job, part, edits) => {
    const overlays = new Map(); // piece -> [{start, end, seg?}]
    const add = (piece, overlay) => {
        if (!overlays.has(piece)) overlays.set(piece, []);
        overlays.get(piece).push(overlay);
    };
    for (const e of edits) {
        if (e.kind === 'keep') continue;
        if (e.kind === 'insert') {
            const { piece, offset } = pointOf(job, part, e.start);
            add(piece, { start: offset, end: offset, seg: e.seg });
            continue;
        }
        const ranges = rangesOf(job, part, e.start, e.end);
        if ([...ranges.keys()].some(p => !isNode(job.run[p]))) return null;
        if (e.kind === 'replace' && ranges.size > 1) return null;
        ranges.forEach(([start, end], piece) => add(piece, {
            start, end,
            seg: e.kind === 'word' ? { ...e.seg, surface: e.surface, at: start } : e.kind === 'replace' ? { t: e.text } : null,
        }));
    }
    const pieces = new Map();
    rangesOf(job, part, 0, part.text.length).forEach(([start, end], piece) => {
        const node = job.run[piece];
        if (!isNode(node)) return;
        const raw = node.nodeValue;
        const segments = [];
        let pos = start;
        (overlays.get(piece) ?? []).sort((x, y) => x.start - y.start || x.end - y.end).forEach(o => {
            if (o.start > pos) segments.push({ t: raw.slice(pos, o.start) });
            if (o.seg) segments.push(o.seg);
            pos = Math.max(pos, o.end);
        });
        if (pos < end) segments.push({ t: raw.slice(pos, end) });
        pieces.set(node, [{ start, end, segments, sentence: part.text, group: part.group }]);
    });
    return pieces;
};

const fallbackPieces = (job, part) => {
    const c = part.fallback;
    if (!c) return new Map();
    const [[piece, [start, end]]] = rangesOf(job, part, c.start, c.end);
    return new Map([[job.run[piece], [{
        start, end, sentence: part.text, group: part.group,
        word: { key: c.key, item: c.items?.[0], surface: c.surface },
    }]]]);
};

// A sentence inside one node renders exactly as validated, reordered or with grammar anywhere.
const wholePiece = (job, part, segments) => {
    const at = i => job.at[part.start + i];
    const piece = at(0).piece;
    if (!at(part.text.length - 1) || at(part.text.length - 1).piece !== piece) return null;
    const used = new Set();
    const placed = [];
    for (const seg of segments) {
        if (seg.w === undefined) {
            placed.push(seg);
            continue;
        }
        const index = Number.isInteger(seg.c) ? seg.c : part.candidates.findIndex((c, i) => !used.has(i) && c.key === seg.w);
        const c = part.candidates[index];
        if (!c || used.has(index)) return null;
        used.add(index);
        placed.push({ ...seg, surface: c.surface, at: at(c.start).offset });
    }
    return new Map([[job.run[piece], [{
        start: at(0).offset, end: at(part.text.length - 1).offset + 1, segments: placed, sentence: part.text, group: part.group,
    }]]]);
};

const placed = (job, part, segments) => {
    const whole = wholePiece(job, part, segments);
    if (whole) return whole;
    const edits = editsFor(part, segments);
    return edits && projectSentence(job, part, edits);
};

/**
 * Turns a job plus rewrites ({id: segments | null}) into render pieces per text node, with
 * node offsets: Map(node -> pieces), with every node of the run. A missing or null rewrite,
 * or one that can't be placed across the run's markup, means the sentence's local fallback.
 */
export const piecesFor = (job, rewrites) => {
    // Every node is rendered, also unchanged, so it is never collected again.
    const byNode = new Map(job.nodes.map(n => [n, []]));
    job.parts.forEach(part => {
        const segments = rewrites[part.id];
        const pieces = (Array.isArray(segments) ? placed(job, part, segments) : null) ?? fallbackPieces(job, part);
        pieces.forEach((list, node) => byNode.set(node, [...(byNode.get(node) ?? []), ...list]));
    });
    return byNode;
};
