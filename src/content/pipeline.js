import { splitSentences } from '../lib/textProcessing.js';

const ids = (() => {
    let counter = 0;
    return () => `s${++counter}`;
})();

/**
 * Finds vocabulary candidates per sentence in each text node.
 * @returns {{jobs: {node, text, parts: {id, start, end}[]}[], sentences: {id, text, candidates}[]}}
 *   Sentences are deduplicated by text; candidate offsets are relative to the sentence.
 */
export const planNodes = (textNodes, matcher) => {
    const byText = new Map();
    const jobs = [];
    textNodes.forEach(node => {
        const text = node.nodeValue;
        const parts = [];
        splitSentences(text).forEach(s => {
            let sentence = byText.get(s.text);
            if (!sentence) {
                const candidates = matcher(s.text);
                if (!candidates.length) return;
                sentence = { id: ids(), text: s.text, candidates };
                byText.set(s.text, sentence);
            }
            parts.push({ id: sentence.id, start: s.start, end: s.end, candidates: sentence.candidates });
        });
        if (parts.length) jobs.push({ node, text, parts });
    });
    return { jobs, sentences: [...byText.values()] };
};

/**
 * Turns a job plus rewrites ({id: segments | null}) into render pieces with node offsets.
 * A missing or null rewrite means local replacement of every candidate.
 */
export const piecesFor = (job, rewrites) => job.parts.flatMap(part => {
    const segments = rewrites[part.id];
    if (Array.isArray(segments)) {
        return [{ start: part.start, end: part.end, segments, candidates: part.candidates }];
    }
    return part.candidates.map(c => ({
        start: part.start + c.start,
        end: part.start + c.end,
        word: { key: c.key, surface: c.surface },
    }));
});
