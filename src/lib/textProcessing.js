const KANJI = /[㐀-䶿一-龯豈-﫿]/u;

export const isKanji = char =>
    typeof char === 'string' && char.length === 1 && KANJI.test(char);

const SENTENCE = /[^.!?。！？]+(?:[.!?。！？]+|$)/g;

/** Sentences with offsets into `text`, so matches can be mapped back onto DOM text nodes. */
export const splitSentences = text => {
    if (typeof text !== 'string') return [];
    return [...text.matchAll(SENTENCE)]
        .map(m => {
            const lead = m[0].length - m[0].trimStart().length;
            const trimmed = m[0].trim();
            const start = m.index + lead;
            return { text: trimmed, start, end: start + trimmed.length };
        })
        .filter(s => s.text);
};

// Function words whose regular "inflections" are mostly different words (he→her, we→wed, she→shed).
const NO_INFLECT = new Set(`
    i you he she it we they me him her us them my your his its our their this that these those
    a an the and or but if so not no yes what when where who whom whose why how which
    to of in on at by for with from up down out over under about
    hello goodbye please sorry thankyou thanks now today tomorrow yesterday
`.split(/\s+/).filter(Boolean));

// Complete form lists: these replace the regular rules for the key.
const IRREGULAR = new Map(Object.entries({
    eat: ['eats', 'ate', 'eaten', 'eating'],
    drink: ['drinks', 'drank', 'drunk', 'drinking'],
    sleep: ['sleeps', 'slept', 'sleeping'],
    go: ['goes', 'went', 'gone', 'going'],
    come: ['comes', 'came', 'coming'],
    speak: ['speaks', 'spoke', 'spoken', 'speaking'],
    read: ['reads', 'reading'],
    write: ['writes', 'wrote', 'written', 'writing'],
    see: ['sees', 'saw', 'seen', 'seeing'],
    hear: ['hears', 'heard', 'hearing'],
    make: ['makes', 'made', 'making'],
    get: ['gets', 'got', 'gotten', 'getting'],
    stand: ['stands', 'stood', 'standing'],
    wake: ['wakes', 'woke', 'woken', 'waking'],
    take: ['takes', 'took', 'taken', 'taking'],
    give: ['gives', 'gave', 'given', 'giving'],
    throw: ['throws', 'threw', 'thrown', 'throwing'],
    find: ['finds', 'found', 'finding'],
    run: ['runs', 'ran', 'running'],
    put: ['puts', 'putting'],
    set: ['sets', 'setting'],
    bring: ['brings', 'brought', 'bringing'],
    keep: ['keeps', 'kept', 'keeping'],
    hold: ['holds', 'held', 'holding'],
    fall: ['falls', 'fell', 'fallen', 'falling'],
    grow: ['grows', 'grew', 'grown', 'growing'],
    break: ['breaks', 'broke', 'broken', 'breaking'],
    think: ['thinks', 'thought', 'thinking'],
    good: ['better', 'best'],
    bad: ['worse', 'worst'],
    new: ['newer', 'newest'],
    person: ['people', 'persons'],
    man: ['men'],
    woman: ['women'],
    child: ['children'],
}));

const VOWEL = /[aeiou]/;
const doublesFinal = w =>
    /[^aeiou][aeiou][^aeiouwxy]$/.test(w) && (w.match(/[aeiou]+/g) ?? []).length === 1;

const regularForms = w => {
    const consonantY = /[^aeiou]y$/.test(w);
    const stem = consonantY ? w.slice(0, -1) + 'i' : w;
    const plural = consonantY ? stem + 'es' : /(s|x|z|ch|sh|o)$/.test(w) ? w + 'es' : w + 's';

    if (/e$/.test(w) && !/(ee|ye|oe)$/.test(w)) {
        const ing = /ie$/.test(w) ? w.slice(0, -2) + 'ying' : w.slice(0, -1) + 'ing';
        return [plural, w + 'd', ing, w + 'r', w + 'st'];
    }
    const base = doublesFinal(w) ? w + w.at(-1) : stem;
    const ing = (doublesFinal(w) ? w + w.at(-1) : w) + 'ing';
    return [plural, base + 'ed', ing, base + 'er', base + 'est'];
};

const formsOf = w => {
    if (IRREGULAR.has(w)) return IRREGULAR.get(w);
    if (NO_INFLECT.has(w) || w.length < 3 || !VOWEL.test(w)) return [];
    return regularForms(w);
};

const BE = ['be', 'am', 'is', 'are', 'was', 'were', 'been', 'being'];

// A verb's own forms: third person, past, -ing (and irregular participles).
const verbForms = w => {
    if (BE.includes(w)) return BE.filter(f => f !== w);
    if (IRREGULAR.has(w)) return IRREGULAR.get(w);
    const [third, past, ing] = formsOf(w);
    return third ? [third, past, ing] : [];
};

// The last word inflects for compounds ("ice creams"); the first, for phrasal verbs ("looked for").
const inflect = key => {
    const words = key.toLowerCase().split(/\s+/);
    const last = words.pop();
    const prefix = words.length ? words.join(' ') + ' ' : '';
    const forms = formsOf(last).map(f => prefix + f);
    if (!words.length) return forms;
    const [first, ...rest] = [...words, last];
    return [...forms, ...verbForms(first).map(f => [f, ...rest].join(' '))];
};

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalizeSurface = s => s.toLowerCase().replace(/\s+/g, ' ');

/**
 * Returns `text => [{key, start, end, surface}]` finding vocabulary words and their
 * English inflections at word boundaries. `key` keeps the vocabulary's original casing.
 */
export const buildMatcher = keys => {
    const formToKey = new Map();
    keys.forEach(key => {
        const base = normalizeSurface(key.trim());
        if (base && !formToKey.has(base)) formToKey.set(base, key);
    });
    keys.forEach(key => inflect(key.trim()).forEach(form => {
        if (!formToKey.has(form)) formToKey.set(form, key);
    }));
    if (!formToKey.size) return () => [];

    const alternation = [...formToKey.keys()]
        .sort((a, b) => b.length - a.length)
        .map(f => escapeRegex(f).replace(/ /g, '\\s+'))
        .join('|');
    // A following apostrophe+letter is a contraction ("I'm"), except possessive 's.
    const after = `(?![\\p{L}\\p{N}_]|['’](?!s(?![\\p{L}\\p{N}_]))\\p{L})`;
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternation})${after}`, 'giu');

    const separated = separableMatcher(keys);
    // The `i` flag also folds look-alikes such as ſ→s, which have no entry in formToKey.
    return text => {
        const found = [...(text ?? '').matchAll(pattern)]
            .map(m => ({ key: formToKey.get(normalizeSurface(m[0])), start: m.index, end: m.index + m[0].length, surface: m[0] }))
            .filter(m => m.key !== undefined);
        const split = separated(text ?? '').sort((a, b) => a.start - b.start)
            .filter((m, i, all) => i === 0 || all[i - 1].end <= m.start);
        // A separated phrasal verb wins over words inside it: the words between stay English.
        return [...split, ...found.filter(m => !split.some(p => m.start < p.end && p.start < m.end))]
            .sort((a, b) => a.start - b.start);
    };
};

// Particles of phrasal verbs that can be separated from their verb ("turn the light off").
const PARTICLES = new Set(['up', 'down', 'off', 'on', 'out', 'in', 'over', 'away', 'back', 'around', 'through']);
// Words that end an object rather than belong to it ("look at it and up").
const NOT_OBJECT = new Set(['and', 'or', 'but', 'to', 'of', 'for', 'with', 'at', 'from', 'by', 'as', 'that', 'which', 'who', 'if', 'when', 'then', 'than', ...PARTICLES]);
const MAX_OBJECT_WORDS = 3;

/** Two-word "verb particle" keys with up to 3 object words between: `inner` is the object. */
const separableMatcher = keys => {
    const verbs = new Map(); // particle -> verb form -> key
    keys.forEach(key => {
        const words = key.trim().toLowerCase().split(/\s+/);
        if (words.length !== 2 || !PARTICLES.has(words[1])) return;
        if (!verbs.has(words[1])) verbs.set(words[1], new Map());
        [words[0], ...verbForms(words[0])].forEach(form => {
            if (!verbs.get(words[1]).has(form)) verbs.get(words[1]).set(form, key);
        });
    });
    const patterns = [...verbs].map(([particle, forms]) => [forms, new RegExp(
        `(?<![\\p{L}\\p{N}_])(${[...forms.keys()].sort((a, b) => b.length - a.length).map(escapeRegex).join('|')})`
        + `((?:\\s+[\\p{L}\\p{N}'’]+){1,${MAX_OBJECT_WORDS}}?)\\s+${particle}(?![\\p{L}\\p{N}_'’])`,
        'giu',
    )]);
    return text => patterns.flatMap(([forms, pattern]) => [...text.matchAll(pattern)].flatMap(m => {
        const object = m[2].trim();
        if (object.split(/\s+/).some(w => NOT_OBJECT.has(w.toLowerCase()))) return [];
        const key = forms.get(m[1].toLowerCase());
        const start = m.index + m[1].length + m[2].indexOf(object);
        return key === undefined ? [] : [{
            key, start: m.index, end: m.index + m[0].length, surface: m[0], inner: { start, end: start + object.length },
        }];
    }));
};
