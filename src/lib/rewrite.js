// LLM rewrite of sentences into validated segments:
//   {t}                  English text
//   {w, native, reading} a vocabulary word, inflected to fit
//   {g}                  a target-language grammar element (only at grammar levels that allow it)

const MIN_OVERLAP = 0.7;
const MAX_FIELD_LENGTH = 60;

// ---- Grammar levels -------------------------------------------------------------------------
// Each level adds instructions to the system prompt. Levels 1+ are not designed yet; define
// them here (with `allowsGrammar: true` where "g" segments are wanted) once agreed.
const GRAMMAR_LEVELS = {
    0: {
        allowsGrammar: false,
        rules: `Do not use "g" segments. Keep the English word order. You may adjust the English slightly around a replaced word so it reads naturally, for example dropping an article or auxiliary verb that the inflected target word already expresses, but otherwise copy the sentence as written.`,
    },
};
// ---------------------------------------------------------------------------------------------

export const effectiveGrammarLevel = level => (Object.hasOwn(GRAMMAR_LEVELS, level) ? level : 0);

const allowsGrammar = level => GRAMMAR_LEVELS[effectiveGrammarLevel(level)].allowsGrammar;

export const rewriteSystemPrompt = level => `You help a language-learning browser extension that mixes a learner's vocabulary into English web pages.

In each sentence, a simple matcher has marked candidate words as {index:text|entry}, where entry is the vocabulary word it matched. Rewrite each sentence as a list of segments:
- {"t": "..."}: English text from the sentence.
- {"w": "entry", "native": "...", "reading": "..."}: a vocabulary word. "w" must be the entry of one of that sentence's candidates. Inflect "native" to fit the sentence (for example past or progressive form) as a complete plain form (食べている, not 食べて), with no particle attached (学校, not 学校に), and give its reading in "reading" (kana for Japanese; an empty string if the language has no separate reading).
- {"g": "..."}: a target-language grammar element such as a particle.

Replace every candidate whose meaning here is the entry's meaning, even if a native speaker might choose a near-synonym. Leave it as English only when:
- the part of speech differs from the entry: a noun entry never replaces a verb or modal (book = 本 does not replace "book a flight");
- it is a grammatical or idiomatic use whose meaning isn't the entry's ("go ahead", "come up with", "make do", "it's about time");
- the sense differs: "hot sauce" means spicy, not 暑い (hot weather); "see a doctor" means consult, not 見る;
- it is part of a name, title, code or abbreviation.
Never write a different word in "native" than the entry. Keep spacing and punctuation.

${GRAMMAR_LEVELS[effectiveGrammarLevel(level)].rules}

Examples (Japanese):
Vocabulary: eat = 食べる (たべる), school = 学校 (がっこう)
s1: I {0:ate|eat} lunch at {1:school|school}.
{"id": "s1", "segments": [{"t": "I "}, {"w": "eat", "native": "食べた", "reading": "たべた"}, {"t": " lunch at "}, {"w": "school", "native": "学校", "reading": "がっこう"}, {"t": "."}]}

Vocabulary: one = 一 (いち)
s2: No {0:one|one} came.
{"id": "s2", "segments": [{"t": "No one came."}]}
("No one" means nobody, not the number.)

Vocabulary: can = 缶 (かん)
s3: You {0:can|can} recycle the {1:can|can}.
{"id": "s3", "segments": [{"t": "You can recycle the "}, {"w": "can", "native": "缶", "reading": "かん"}, {"t": "."}]}
(The first "can" is the verb; the entry is the container.)

Negation and auxiliaries: either keep the English auxiliary and use the plain dictionary form, or move its meaning into the Japanese form and drop the English. Never do both.
s4: She {0:doesn't eat|eat} meat.
{"id": "s4", "segments": [{"t": "She "}, {"w": "eat", "native": "食べない", "reading": "たべない"}, {"t": " meat."}]}
(Not "She doesn't 食べない": that says the negation twice.)

Answer with JSON only, covering every sentence id: {"sentences": [{"id": "s1", "segments": [...]}]}`;

const closed = (properties) => ({
    type: 'object',
    properties: Object.fromEntries(properties.map(p => [p, { type: 'string' }])),
    required: properties,
    additionalProperties: false,
});

export const REWRITE_SCHEMA = {
    type: 'object',
    properties: {
        sentences: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'string' },
                    segments: {
                        type: 'array',
                        items: { anyOf: [closed(['t']), closed(['w', 'native', 'reading']), closed(['g'])] },
                    },
                },
                required: ['id', 'segments'],
                additionalProperties: false,
            },
        },
    },
    required: ['sentences'],
    additionalProperties: false,
};

const markCandidates = ({ text, candidates }) => {
    let out = '';
    let pos = 0;
    candidates.forEach((c, i) => {
        out += text.slice(pos, c.start) + `{${i}:${c.surface}|${c.key}}`;
        pos = c.end;
    });
    return out + text.slice(pos);
};

/** `sentences`: [{id, text, candidates: [{key, start, end, surface}]}], candidates in text order. */
export const buildRewritePrompt = (sentences, vocab, lang) => {
    const keys = [...new Set(sentences.flatMap(s => s.candidates.map(c => c.key)))];
    const vocabList = keys
        .map(key => {
            const { native = '', ruby } = vocab[key] ?? {};
            return `${key} = ${native}${ruby && ruby !== native ? ` (${ruby})` : ''}`;
        })
        .join('\n');
    const lines = sentences.map(s => `${s.id}: ${markCandidates(s)}`).join('\n');
    return `Target language: ${lang}\n\nVocabulary:\n${vocabList}\n\nSentences:\n${lines}`;
};

const extractJson = text => {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end < start) return null;
    try {
        return JSON.parse(text.slice(start, end + 1));
    } catch {
        return null;
    }
};

const tokens = text => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

// Rewrites are cached and served on other pages, so English in "t" may only reuse the
// sentence's own words (in any order; grammar levels reorder), plus these.
const ADDABLE = new Set(['a', 'an', 'the']);

const isText = v => typeof v === 'string' && v.length <= MAX_FIELD_LENGTH;

// "native" and "reading" are free LLM text that gets cached, so they must stay a form of the
// entry: not much longer, and (for native) containing the first half of its letters. The
// stem may sit anywhere: counters and folded modifiers come before it (ヶ月, あまり忙しくない).
// Irregular stems fall back to local replacement.
const MAX_EXTRA_CHARS = 8;
const letters = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const notMuchLonger = (form, base) => [...form].length <= [...base].length + MAX_EXTRA_CHARS;
const containsStem = (form, base) => {
    const b = [...letters(base)];
    return letters(form).includes(b.slice(0, Math.max(1, Math.ceil(b.length / 2))).join(''));
};
const isInflectionOf = (seg, entry) =>
    typeof entry?.native === 'string' && entry.native
    && notMuchLonger(seg.native, entry.native) && containsStem(seg.native, entry.native)
    && (!seg.reading || notMuchLonger(seg.reading, entry.ruby || entry.native));

// Grammar particles a model tends to glue onto a word ("私は") when it may not use "g"
// segments. Only an exact entry+particle is unglued: inflections can end in the same
// characters (飲んで, 見ても).
const PARTICLES = {
    ja: ['は', 'が', 'を', 'に', 'で', 'と', 'へ', 'も', 'の'],
    ko: ['은', '는', '이', '가', '을', '를', '에', '도'],
};

const unglue = (form, base, lang) => {
    const particle = base && (PARTICLES[lang] ?? []).find(p => form === base + p);
    return particle ? base : form;
};

class Rejected extends Error {}
const reject = reason => {
    throw new Rejected(reason);
};

/** Returns normalized segments; throws Rejected if the rewrite can't be trusted. */
const validateSegments = (segments, sentence, level, vocab, lang) => {
    if (!Array.isArray(segments)) reject('segments is not a list');
    const keyByLower = new Map(sentence.candidates.map(c => [c.key.toLowerCase(), c.key]));
    // Where each candidate sits, in tokens, so a key that matched twice is assigned to the
    // occurrence the English written so far leads up to, not just the first one.
    const unused = sentence.candidates.map(c => ({ ...c, at: tokens(sentence.text.slice(0, c.start)).length }));
    const out = [];
    const used = [];
    const written = [];

    for (const seg of segments) {
        const fields = seg && typeof seg === 'object' ? Object.keys(seg) : [];
        if (fields.length === 1 && typeof seg.t === 'string') {
            out.push({ t: seg.t });
            written.push(...tokens(seg.t));
        } else if (fields.length === 1 && isText(seg.g) && seg.g && allowsGrammar(level)) {
            out.push({ g: seg.g });
        } else if (typeof seg?.w === 'string' && fields.every(f => ['w', 'native', 'reading'].includes(f))) {
            const key = keyByLower.get(seg.w.toLowerCase());
            const at = used.length + written.length;
            const idx = unused.reduce((best, c, i) => (c.key === key
                && (best < 0 || Math.abs(c.at - at) < Math.abs(unused[best].at - at)) ? i : best), -1);
            if (idx < 0) reject(`"${seg.w}" is not an unused candidate`);
            if (!isText(seg.native) || !seg.native.trim()) reject(`bad native for "${key}"`);
            const entry = Object.hasOwn(vocab, key) ? vocab[key] : null;
            let native = seg.native;
            let reading = isText(seg.reading) ? seg.reading : '';
            if (!allowsGrammar(level)) {
                native = unglue(native, entry?.native, lang);
                reading = unglue(reading, entry?.ruby, lang);
            }
            if (!isInflectionOf({ native, reading }, entry)) {
                reject(`"${seg.native}" (${seg.reading}) is not a form of "${key}"`);
            }
            out.push({ w: key, native, reading });
            used.push(...tokens(unused.splice(idx, 1)[0].surface));
        } else {
            reject(`unexpected segment ${JSON.stringify(seg)}`);
        }
    }

    const available = new Map();
    const original = tokens(sentence.text);
    original.forEach(t => available.set(t, (available.get(t) ?? 0) + 1));
    let kept = 0;
    for (const t of [...used, ...written]) {
        if (available.get(t) > 0) {
            available.set(t, available.get(t) - 1);
            kept++;
        } else if (!ADDABLE.has(t)) {
            reject(`"${t}" is not in the sentence`);
        }
    }
    // Dropping a few words is fine; dropping most of the sentence is not a rewrite.
    const overlap = (2 * kept) / (used.length + written.length + original.length);
    if (overlap < MIN_OVERLAP) reject('too much of the sentence was dropped');
    return out;
};

/**
 * Returns {sentenceId: segments} for the sentences whose rewrite passed validation,
 * or null if the reply is unusable. Missing sentences fall back to local replacement.
 */
export const parseRewrites = (text, sentences, level, vocab, lang) => {
    const data = extractJson(text ?? '');
    if (!Array.isArray(data?.sentences)) return null;
    const byId = new Map(sentences.map(s => [s.id, s]));
    const result = {};
    const counts = new Map();
    data.sentences.forEach(entry => counts.set(entry?.id, (counts.get(entry?.id) ?? 0) + 1));
    data.sentences.forEach(entry => {
        const sentence = byId.get(entry?.id);
        // Another sentence's text could have asked for a second answer to this one.
        if (!sentence) return;
        try {
            if (counts.get(entry.id) > 1) reject('answered more than once');
            result[sentence.id] = validateSegments(entry.segments, sentence, level, vocab, lang);
        } catch (err) {
            if (!(err instanceof Rejected)) throw err;
            // Info, not error: tells validation rejects apart from API failures.
            console.info(`Rewrite of ${sentence.id} rejected (${sentence.text}):`, err.message);
        }
    });
    return result;
};
