// LLM rewrite of sentences into validated segments:
//   {t}                        English text
//   {w, item, native, reading, note?} a vocabulary word (the item picked for the key), inflected
//                              to fit; `note` explains grammar the form adds. Validated ones
//                              also get `c`, the index of the candidate replaced.
//   {g}                        a target-language grammar element (only at grammar levels that allow it)
//
// `vocab` maps each English key to its items, most wanted first: [{item, native, ruby?, gloss?}].
// A candidate may carry `items`, the ids still allowed in its sentence.
import { isKanji } from './textProcessing.js';

// Part of every cache key: bump it when the prompt or validator changes what a rewrite means.
export const PROMPT_VERSION = 13;

const MIN_OVERLAP = 0.7;
const MAX_FIELD_LENGTH = 60;

// ---- Grammar levels -------------------------------------------------------------------------
// Each level adds instructions to the system prompt. Levels 1+ are not designed yet; define
// them here (with `allowsGrammar: true` where "g" segments are wanted) once agreed.
const GRAMMAR_LEVELS = {
    0: {
        allowsGrammar: false,
        rules: `Do not use "g" segments. Keep the English word order. You may drop an English word that the Japanese form already expresses (an article, auxiliary or negation), but otherwise copy the sentence as written.`,
    },
};
// ---------------------------------------------------------------------------------------------

export const effectiveGrammarLevel = level => (Object.hasOwn(GRAMMAR_LEVELS, level) ? level : 0);

const allowsGrammar = level => GRAMMAR_LEVELS[effectiveGrammarLevel(level)].allowsGrammar;

const label = ({ native, ruby }) => `${native}${ruby && ruby !== native ? ` (${ruby})` : ''}`;
const describeOption = option => `${label(option)}${option.gloss ? ` (${option.gloss})` : ''}`;

const markCandidates = ({ text, candidates }) => {
    let out = '';
    let pos = 0;
    candidates.forEach((c, i) => {
        out += text.slice(pos, c.start) + `{${i}:${c.surface}|${c.key}}`;
        pos = c.end;
    });
    return out + text.slice(pos);
};

const allowedFor = (candidate, vocab) => {
    const options = Object.hasOwn(vocab, candidate.key) && Array.isArray(vocab[candidate.key]) ? vocab[candidate.key] : [];
    return candidate.items ? options.filter(o => candidate.items.includes(o.item)) : options;
};

const vocabLines = (sentences, vocab) => {
    const offered = new Map();
    sentences.forEach(s => s.candidates.forEach(c => {
        if (!offered.has(c.key)) offered.set(c.key, new Set());
        allowedFor(c, vocab).forEach(o => offered.get(c.key).add(o));
    }));
    return [...offered].map(([key, options]) => `${key} = ${[...options].map(describeOption).join(' | ')}`);
};

// Worked examples, shown to the model and checked against the validator by the tests.
const at = (text, surface, key, from = 0) => {
    const start = text.indexOf(surface, from);
    return { key, start, end: start + surface.length, surface };
};
const eat = [{ item: '食べる', native: '食べる', ruby: 'たべる' }];
const time = [{ item: '時間', native: '時間', ruby: 'じかん' }, { item: '回', native: '回', ruby: 'かい', gloss: 'an occurrence, counted' }];
export const EXAMPLES = [
    {
        vocab: { eat, school: [{ item: '学校', native: '学校', ruby: 'がっこう' }] },
        text: 'I ate lunch at school.',
        candidates: text => [at(text, 'ate', 'eat'), at(text, 'school', 'school')],
        segments: [{ t: 'I ' }, { w: 'eat', item: '食べる (たべる)', native: '食べた', reading: 'たべた', note: 'past: ate' }, { t: ' lunch at ' }, { w: 'school', item: '学校 (がっこう)', native: '学校', reading: 'がっこう' }, { t: '.' }],
    },
    {
        vocab: { time },
        text: 'We spent a lot of time there and went back many times.',
        candidates: text => [at(text, 'time', 'time'), at(text, 'times', 'time')],
        segments: [{ t: 'We spent a lot of ' }, { w: 'time', item: '時間 (じかん)', native: '時間', reading: 'じかん' }, { t: ' there and went back ' }, { w: 'time', item: '回 (かい)', native: '回', reading: 'かい' }, { t: '.' }],
        note: '(Two senses of one key: duration, then a counted occurrence.)',
    },
    {
        vocab: { one: [{ item: '一', native: '一', ruby: 'いち' }] },
        text: 'No one came.',
        candidates: text => [at(text, 'one', 'one')],
        segments: [{ t: 'No one came.' }],
        note: '("No one" means nobody, not the number.)',
    },
    {
        vocab: { eat },
        text: "She doesn't eat meat.",
        candidates: text => [at(text, 'eat', 'eat')],
        segments: [{ t: 'She ' }, { w: 'eat', item: '食べる (たべる)', native: '食べない', reading: 'たべない', note: "negative: doesn't eat" }, { t: ' meat.' }],
        note: '(The negation moved into 食べない, so "doesn\'t" is dropped. "She doesn\'t 食べない" would say it twice.)',
    },
    {
        vocab: { important: [{ item: '重要', native: '重要', ruby: 'じゅうよう' }] },
        text: 'Speed is more important than size.',
        candidates: text => [at(text, 'important', 'important')],
        segments: [{ t: 'Speed is more ' }, { w: 'important', item: '重要 (じゅうよう)', native: '重要', reading: 'じゅうよう' }, { t: ' than size.' }],
        note: '(The English keeps the comparison, so the word stays plain: not "より重要 than size".)',
    }
].map(({ candidates, ...example }) => ({ ...example, candidates: candidates(example.text) }));

const exampleText = EXAMPLES.map((ex, i) => {
    const id = `s${i + 1}`;
    return [
        `Vocabulary: ${vocabLines([ex], ex.vocab).join(', ')}`,
        `${id}: ${markCandidates(ex)}`,
        JSON.stringify({ id, segments: ex.segments }),
        ...(ex.note ? [ex.note] : []),
    ].join('\n');
}).join('\n\n');

export const rewriteSystemPrompt = level => `You help a language-learning browser extension that mixes a learner's vocabulary into English web pages.

In each sentence, a simple matcher has marked candidates as {index:text|key}, where key is the English key it matched. The vocabulary gives each key's Japanese word, or several words separated by "|" when the key has several senses, each with its reading and sometimes a note on its meaning. For each candidate, pick the word that fits, or keep the English.

Rewrite each sentence as a list of segments:
- {"t": "..."}: English text from the sentence.
- {"w": "key", "item": "word (reading)", "native": "...", "reading": "...", "note": "..."}: a vocabulary word. "w" must be the key of one of that sentence's candidates. "item" is the word you picked, copied with its reading exactly as listed, e.g. "回 (かい)". "native" is that word inflected to fit the sentence (past, progressive, negative, or the te-form where the clause needs it), with no particle or English ending attached (学校, not 学校に; 文字, not 文字s).; "reading" is its reading (kana for Japanese; an empty string if the language has no separate reading). Only when "native" differs from the listed word, add "note": one short English line naming the grammar it adds ("past: ate", "より = more than (comparative)", "〜ている: ongoing action"); otherwise leave "note" out.
- {"g": "..."}: a target-language grammar element such as a particle.

Replace a candidate when its meaning here is the word's meaning. Keep it in English when:
- the part of speech differs from the word: a noun never replaces a verb or modal (book = 本 does not replace "book a flight");
- it is a grammatical or idiomatic use whose meaning isn't the word's ("go ahead", "come up with", "make do", "it's about time");
- the sense differs: "hot sauce" means spicy, not 暑い (hot weather); "see a doctor" means consult, not 見る;
- idiomatic Japanese would use a different word here: wear = 着る does not replace "wear shoes" (履く); play = 遊ぶ does not replace "play the piano" (弾く).
"native" must be a form of the word you picked, never a different word. Prefer the word's plain form with the English modifier kept ("more 重要", "higher" → "more 高い") over building a construction such as より高い; use one only where the English has no word to keep, and then explain it in "note".

Grammar in the Japanese form: if "native" carries some grammar (negation, comparison with より, tense, potential, passive), drop the English words for it. Never express it twice: not "don't 知らない", not "a より良い term than". If you keep the English words, use the plain form.
Copy numbers, punctuation and spacing exactly as written. A number may move into the Japanese form with its counter ("three times" → 三回); then drop it from the English, never write it twice (not "three 三回").

${GRAMMAR_LEVELS[effectiveGrammarLevel(level)].rules}

Examples (Japanese; their words are for the examples only):
${exampleText}

Answer with JSON only, covering every sentence id: {"sentences": [{"id": "s1", "segments": [...]}]}`;

const closed = (required, optional = []) => ({
    type: 'object',
    properties: Object.fromEntries([...required, ...optional].map(p => [p, { type: 'string' }])),
    required,
    additionalProperties: false,
});

// "g" stays offered where the level forbids it: removing it cost about 4 points of correct
// picks live, and a stray one is dropped anyway.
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
                        items: {
                            anyOf: [
                                closed(['t']),
                                closed(['w', 'item', 'native', 'reading'], ['note']),
                                closed(['g']),
                            ],
                        },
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

/** `sentences`: [{id, text, candidates: [{key, start, end, surface, items?}]}]. */
// Only for batches that need it: in the system prompt it cost about 4 points of correct picks.
const SEPARATED = `Note: a candidate with words between its verb and particle ({0:picked it up|pick up}) stands for the verb and particle only. Put the word where the verb is and copy the words between, unchanged, into the "t" right after it: [{"t": "She "}, {"w": "pick up", "item": "拾う (ひろう)", "native": "拾った", "reading": "ひろった", "note": "past: picked up"}, {"t": " it and left."}].`;

export const buildRewritePrompt = (sentences, vocab, lang) => {
    const lines = sentences.map(s => `${s.id}: ${markCandidates(s)}`).join('\n');
    const separated = sentences.some(s => s.candidates.some(c => c.inner)) ? `\n\n${SEPARATED}` : '';
    return `Target language: ${lang}\n\nVocabulary:\n${vocabLines(sentences, vocab).join('\n')}\n\nSentences:\n${lines}${separated}`;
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

const tokens = text => text.toLowerCase().replace(/’/g, "'").match(/[\p{L}\p{N}']+/gu) ?? [];

// Rewrites are cached and served on other pages, so English in "t" may only reuse the
// sentence's own words, plus these.
const ADDABLE = new Set(['a', 'an', 'the']);
const NEGATORS = new Set(['not', 'never', 'cannot', 'no', 'nobody', 'nothing', 'none', 'neither', 'nor', 'nowhere']);
const isNegator = t => NEGATORS.has(t) || t.endsWith("n't");
const COMPARATIVES = new Set(['than', 'more', 'less']);
// Numbers in order, as written: digits, or English number words as digits.
const NUMBER_WORDS = Object.fromEntries([
    ...'zero one two three four five six seven eight nine ten eleven twelve'.split(' ').map((w, i) => [w, String(i)]),
    ...'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ').map((w, i) => [w, String(20 + 10 * i)]),
]);
const numbers = text => [...text.normalize('NFKC').matchAll(/\d+(?:[.,]\d+)*|[a-z]+/gi)]
    .map(([m]) => (/\d/.test(m) ? m : NUMBER_WORDS[m.toLowerCase()]))
    .filter(Boolean);
// Apostrophes and hyphens belong to words ("doesn't", "well-known"), so they aren't compared.
const punctuation = text => text.normalize('NFKC').match(/[.,!?;:()[\]"“”…—–]/g) ?? [];
// Everything that is not a word or space: English may drop these, never add one.
const symbols = text => text.normalize('NFKC').match(/[^\p{L}\p{N}\p{M}\s'’]/gu) ?? [];
const within = (part, whole) => {
    const left = new Map();
    whole.forEach(x => left.set(x, (left.get(x) ?? 0) + 1));
    return part.every(x => left.get(x) > 0 && left.set(x, left.get(x) - 1));
};

const squash = s => s.replace(/\s+/g, ' ').trim();
const isText = v => typeof v === 'string' && v.length <= MAX_FIELD_LENGTH;

// "native" and "reading" are free LLM text that gets cached, so they must stay a form of the
// word: not much longer, and recognisably the word. Counters and folded modifiers may come
// before it (三回, ヶ月).
const MAX_EXTRA_CHARS = 8;
const letters = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const notMuchLonger = (form, base) => [...form].length <= [...base].length + MAX_EXTRA_CHARS;
const halfOf = s => [...s].slice(0, Math.max(1, Math.ceil([...s].length / 2))).join('');
const containsStem = (form, base) => letters(form).includes(halfOf(letters(base)));

const isKana = ch => /^[\p{Script=Hiragana}\p{Script=Katakana}ー]$/u.test(ch);
const hiragana = s => s.replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
const NUMERAL = /^[0-9０-９〇一二三四五六七八九十百千万億]$/u;
// Kanji that follow a number as counters. 日 and 本 are among them, so a counter only counts
// right after a numeral (三日), never on its own (日本 is not a form of 本).
const COUNTERS = new Set([...'回人本枚匹個冊台杯度番階件名歳才年月日時分秒週円点位頭羽軒着通号倍割']);

// The numbers a Japanese form writes (三ヶ月, 3回), as digits.
const KANJI_DIGITS = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const KANJI_UNITS = { 十: 10, 百: 100, 千: 1000 };
const KANJI_GROUPS = { 万: 1e4, 億: 1e8 };
const numeralValue = run => {
    if (/^\d+$/.test(run)) return run;
    let total = 0;
    let group = 0;
    let digit = 0;
    for (const ch of run) {
        if (/\d/.test(ch)) digit = digit * 10 + Number(ch);
        else if (ch in KANJI_DIGITS) digit = digit * 10 + KANJI_DIGITS[ch];
        else if (ch in KANJI_UNITS) {
            group += (digit || 1) * KANJI_UNITS[ch];
            digit = 0;
        } else {
            total += (group + digit || 1) * KANJI_GROUPS[ch];
            group = digit = 0;
        }
    }
    return String(total + group + digit);
};
// Written with numerals, but no number: most, together, enough, once (at all), general, whole life.
const NOT_NUMBERS = /一番|一緒|十分|一応|一般|一生|一体|一旦|一気/g;
const formNumbers = native => [...native.normalize('NFKC').replace(NOT_NUMBERS, '').matchAll(/[0-9〇一二三四五六七八九十百千万億]+/gu)].map(([m]) => numeralValue(m));

// Kana spelling the start of the word's kana. くる and する change their stem (こない, しない).
const hasJapaneseStem = (form, base) => {
    const stem = letters(hiragana(base)).replace(/[くす]る$/, '');
    return !stem || letters(hiragana(form)).includes(halfOf(stem));
};

// Every kanji of the word, in order; anything else is kana, 々, a numeral or a counter.
const isJapaneseForm = (native, base) => {
    const want = [...base].filter(isKanji);
    let found = 0;
    let prev = '';
    for (const ch of native) {
        if (found < want.length && ch === want[found]) found++;
        else if (!(isKana(ch) || ch === '々' || NUMERAL.test(ch) || (COUNTERS.has(ch) && NUMERAL.test(prev)))) return false;
        prev = ch;
    }
    return found === want.length && (want.length > 0 || hasJapaneseStem(native, base));
};

// The reading must be kana and contain the start of the word's reading; numbers change a
// counter's reading (三人 さんにん). A word without a reading learns this one, so it may take
// at most about three kana per kanji (承る うけたまわる is the long end).
const KANA_PER_KANJI = 3;
const fitsKanji = (reading, native) => {
    const chars = [...native];
    const kanji = chars.filter(ch => isKanji(ch) || ch === '々').length;
    return [...reading].length <= KANA_PER_KANJI * kanji + (chars.length - kanji) + 2;
};
const isJapaneseReading = (reading, native, ruby) =>
    [...reading].every(isKana) && fitsKanji(reading, native)
    && (!ruby || NUMERAL.test([...native][0]) || hasJapaneseStem(reading, ruby));

// Pinyin, with tone marks or tone numbers.
const PINYIN = /^[a-zA-Zü\u00C0-\u017F\u01CD-\u01DC\u0300-\u036F1-5' ]+$/;
const isChineseReading = (reading, native) => PINYIN.test(reading) && [...reading].length <= 7 * [...native].length;

const isInflectionOf = ({ native, reading }, entry, lang) => {
    if (typeof entry?.native !== 'string' || !entry.native || !notMuchLonger(native, entry.native)) return false;
    if (reading && !notMuchLonger(reading, entry.ruby || entry.native)) return false;
    if (lang === 'ja') return isJapaneseForm(native, entry.native) && (!reading || isJapaneseReading(reading, native, entry.ruby));
    if (lang === 'zh' && reading && !isChineseReading(reading, native)) return false;
    return containsStem(native, entry.native);
};

// Grammar a form carries that the word itself doesn't (少ない is not a negation).
const NEGATIVE = { ja: /な(い|かっ|く|けれ|きゃ)|ず|ぬ|ません/ };
// "Must" is built from negations (選ばなければならない) but isn't one.
const OBLIGATION = { ja: /な(ければ|くては|くちゃ|きゃ)(ならない|いけない|だめ)?/g };
const COMPARATIVE = { ja: /より/ };
const COMPARATIVE_NOTE = 'より: comparative, more than';

// Notes are cached and shown in tooltips: short plain text, nothing that reads as a link, and
// no digits (phone numbers, codes); grammar needs none.
const MAX_NOTE = 80;
const LINKISH = /:\/\/|www\.|\b[\w-]+\.(?:[a-z]{2,})\b/i;
const cleanNote = note => {
    const text = typeof note === 'string' ? note.trim() : '';
    return text && text.length <= MAX_NOTE && !LINKISH.test(text) && !/\p{Nd}/u.test(text) ? text : null;
};
const adds = (pattern, form, base) => Boolean(pattern?.test(form) && !pattern.test(base));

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

// "item" names the word picked, as listed: "市場 (いちば)". The reading only matters when two
// of the words are written the same.
const pickOption = (name, options) => {
    if (name === undefined) return options.length === 1 ? options[0] : null;
    if (typeof name !== 'string') return null;
    const [, native, ruby] = name.match(/^\s*([^(]*?)\s*(?:\(([^)]*)\)[\s\S]*)?$/);
    const hits = options.filter(o => o.native === native);
    return hits.length > 1 ? hits.find(o => o.ruby === ruby?.trim()) ?? null : hits[0] ?? null;
};

const isSubsequence = (part, whole) => {
    let i = 0;
    return part.every(t => {
        while (i < whole.length && whole[i] !== t) i++;
        return i++ < whole.length;
    });
};

class Rejected extends Error {}
const reject = reason => {
    throw new Rejected(reason);
};

/** Returns normalized segments; throws Rejected if the rewrite can't be trusted. */
const validateSegments = (segments, sentence, level, vocab, lang) => {
    if (!Array.isArray(segments)) reject('segments is not a list');
    // Models sometimes name the matched text ("characters") rather than its key.
    const keyByLower = new Map([
        ...sentence.candidates.map(c => [c.surface.toLowerCase(), c.key]),
        ...sentence.candidates.map(c => [c.key.toLowerCase(), c.key]),
    ]);
    // Where each candidate sits, in tokens, so a key that matched twice is assigned to the
    // occurrence the English written so far leads up to, not just the first one.
    const unused = sentence.candidates.map((c, index) => ({ ...c, index, at: tokens(sentence.text.slice(0, c.start)).length }));
    const out = [];
    const emitted = []; // English tokens in output order: written text and replaced surfaces
    let english = '';
    const numbersSaid = []; // in t and in forms, in order
    let negatedForms = 0;
    let comparedForms = 0;

    // After a separated phrasal verb, its object must come next, in English: {object, particle}.
    let between = null;
    for (const seg of segments) {
        const fields = seg && typeof seg === 'object' ? Object.keys(seg) : [];
        const isT = fields.length === 1 && typeof seg.t === 'string';
        if (between && !(isT && squash(seg.t).toLowerCase().startsWith(squash(between.object).toLowerCase()))) {
            reject(`"${between.object}" must follow its verb in English`);
        }
        if (isT) {
            out.push({ t: seg.t });
            const written = tokens(seg.t).map(t => ({ t, written: true }));
            if (between) written.splice(tokens(between.object).length, 0, ...tokens(between.particle).map(t => ({ t, written: false })));
            between = null;
            emitted.push(...written);
            english += seg.t;
            numbersSaid.push(...numbers(seg.t));
        } else if (fields.length === 1 && isText(seg.g) && seg.g && allowsGrammar(level)) {
            out.push({ g: seg.g });
        } else if (fields.length === 1 && isText(seg.g)) {
            // Grammar the level doesn't allow: the English around it still reads.
        } else if (typeof seg?.w === 'string' && fields.every(f => ['w', 'item', 'native', 'reading', 'note'].includes(f))) {
            const key = keyByLower.get(seg.w.toLowerCase());
            const pos = emitted.length;
            const idx = unused.reduce((best, c, i) => (c.key === key
                && (best < 0 || Math.abs(c.at - pos) < Math.abs(unused[best].at - pos)) ? i : best), -1);
            if (idx < 0) reject(`"${seg.w}" is not an unused candidate`);
            const entry = pickOption(seg.item, allowedFor(unused[idx], vocab));
            if (!entry) reject(`"${seg.item}" is not one of the words for "${key}"`);
            if (!isText(seg.native) || !seg.native.trim()) reject(`bad native for "${key}"`);
            let native = seg.native;
            let reading = isText(seg.reading) ? seg.reading : '';
            if (!allowsGrammar(level)) {
                native = unglue(native, entry.native, lang);
                reading = unglue(reading, entry.ruby, lang);
            }
            if (!isInflectionOf({ native, reading }, entry, lang)) {
                reject(`"${seg.native}" (${seg.reading}) is not a form of ${label(entry)}`);
            }
            if (adds(NEGATIVE[lang], OBLIGATION[lang] ? native.replace(OBLIGATION[lang], '') : native, entry.native)) negatedForms++;
            const compared = adds(COMPARATIVE[lang], native, entry.native);
            if (compared) comparedForms++;
            const note = native !== entry.native && (cleanNote(seg.note) ?? (compared ? COMPARATIVE_NOTE : null));
            out.push({ w: key, item: entry.item, native, reading, ...(note ? { note } : {}), c: unused[idx].index });
            const c = unused.splice(idx, 1)[0];
            const inner = c.inner && sentence.text.slice(c.inner.start, c.inner.end);
            // The word stands for verb and particle; the object between stays English.
            if (inner) between = { object: inner, particle: sentence.text.slice(c.inner.end, c.end) };
            const surface = inner ? sentence.text.slice(c.start, c.inner.start) : c.surface;
            emitted.push(...tokens(surface).map(t => ({ t, written: false })));
            // A word written with a numeral (一緒, 一) adds no number of its own: it means its English.
            numbersSaid.push(...(formNumbers(entry.native).length ? numbers(surface) : formNumbers(native)));
        } else {
            reject(`unexpected segment ${JSON.stringify(seg)}`);
        }
    }

    if (between) reject(`"${between.object}" must follow its verb in English`);

    const original = tokens(sentence.text);
    const available = new Map();
    original.forEach(t => available.set(t, (available.get(t) ?? 0) + 1));
    let kept = 0;
    emitted.forEach(({ t }) => {
        if (available.get(t) > 0) {
            available.set(t, available.get(t) - 1);
            kept++;
        } else if (!ADDABLE.has(t)) {
            reject(`"${t}" is not in the sentence`);
        }
    });
    // Dropping a few words is fine; dropping most of the sentence is not a rewrite.
    const overlap = (2 * kept) / (emitted.length + original.length);
    if (overlap < MIN_OVERLAP) reject('too much of the sentence was dropped');

    if (!allowsGrammar(level)) {
        const content = list => list.filter(t => !ADDABLE.has(t));
        if (!isSubsequence(content(emitted.map(e => e.t)), content(original))) reject('the English word order changed');
    }
    // A negation may move into the Japanese form, but not vanish or be said twice.
    const written = emitted.filter(e => e.written).map(e => e.t);
    const negators = list => list.filter(isNegator).length;
    if (negators(written) + negatedForms !== negators(original)) reject('negation dropped or doubled');
    if (comparedForms && written.some(t => COMPARATIVES.has(t))) reject('comparison said twice');
    // A number may move into a form (三ヶ月 for "3 months"), but not change or be said twice.
    if (numbersSaid.join() !== numbers(sentence.text).join()) reject('numbers changed');
    if (punctuation(english).join('') !== punctuation(sentence.text).join('')) reject('punctuation changed');
    if (!within(symbols(english), symbols(sentence.text))) reject('a symbol was added');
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
            result[sentence.id] = validateSegments(entry.segments, sentence, level, vocab ?? {}, lang);
        } catch (err) {
            if (!(err instanceof Rejected)) throw err;
            // Info, not error: tells validation rejects apart from API failures.
            console.info(`Rewrite of ${sentence.id} rejected (${sentence.text}):`, err.message);
        }
    });
    return result;
};
