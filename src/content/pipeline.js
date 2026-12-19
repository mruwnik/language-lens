import { splitSentences } from '../lib/textProcessing.js';

// How much of a page may change. Until spaced repetition decides what is due, this keeps
// pages readable; `rank` (from vocab.js) decides which words get the places.
export const DENSITY = {
    perSentence: 2,
    perNode: 4,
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
        .filter(c => !AMBIGUOUS.has(c.key.toLowerCase()))
        .sort(byRank(rank))[0] ?? null;
};

/**
 * Picks vocabulary candidates per sentence in each text node, within DENSITY.
 * `rank(key)` orders eligible words (lower first) and is undefined for words not to show.
 * @returns {{jobs: {node, text, parts: {id, start, end, candidates, fallback}[]}[], sentences: {id, text, candidates}[]}}
 *   Sentences are deduplicated by text; candidate offsets are relative to the sentence.
 *   `fallback` is the one candidate to replace locally if the sentence gets no rewrite.
 */
export const planNodes = (textNodes, matcher, rank) => {
    const byText = new Map();
    const jobs = [];
    textNodes.forEach(node => {
        const text = node.nodeValue;
        const all = splitSentences(text);
        const maxFallbacks = Math.ceil(all.length / DENSITY.fallbackSentencesPerWord);
        let budget = DENSITY.perNode;
        let fallbacks = 0;
        const parts = [];
        all.forEach(s => {
            if (budget <= 0) return;
            let sentence = byText.get(s.text);
            if (!sentence) {
                const candidates = select(matcher(s.text), Math.min(DENSITY.perSentence, budget), rank);
                if (!candidates.length) return;
                sentence = { id: ids(), text: s.text, candidates };
                sentence.fallback = fallbackFor(sentence, rank);
                byText.set(s.text, sentence);
            }
            budget -= sentence.candidates.length;
            const fallback = fallbacks < maxFallbacks ? sentence.fallback : null;
            if (fallback) fallbacks++;
            parts.push({ id: sentence.id, start: s.start, end: s.end, candidates: sentence.candidates, fallback });
        });
        if (parts.length) jobs.push({ node, text, parts });
    });
    return {
        jobs,
        sentences: [...byText.values()].map(({ id, text, candidates }) => ({ id, text, candidates })),
    };
};

/**
 * Turns a job plus rewrites ({id: segments | null}) into render pieces with node offsets.
 * A missing or null rewrite means the sentence's local fallback, if it has one.
 */
export const piecesFor = (job, rewrites) => job.parts.flatMap(part => {
    const segments = rewrites[part.id];
    if (Array.isArray(segments)) {
        return [{ start: part.start, end: part.end, segments, candidates: part.candidates }];
    }
    if (!part.fallback) return [];
    return [{
        start: part.start + part.fallback.start,
        end: part.start + part.fallback.end,
        word: { key: part.fallback.key, item: part.fallback.items?.[0], surface: part.fallback.surface },
    }];
});
