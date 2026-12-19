// Vocabulary items, shared with the server's learn deck: an item's id is its native front,
// with "#tag" only when two fronts collide (方 / 方#ほう). `keys` are the English words it
// replaces. Pages still work in English keys, through wordsView.
import { EMPTY_STATE, retrievability } from './fsrs.js';

export const VERSION = 2;
// Furigana stay until the reading has been remembered this long.
export const RUBY_UNTIL_DAYS = 21;

export const front = id => id.split('#')[0];

/** Marks a sentence where an item's word was wrong ("wrong here"). */
// A hash, so page text isn't kept; "#" tells it from entries that stored the sentence itself.
export const blockKey = (item, sentence) => `${item}\u0000#${hash53(sentence)}`;
export const asBlockKey = entry => {
    const [item, rest] = entry.split('\u0000');
    return rest?.startsWith('#') ? entry : blockKey(item, rest ?? '');
};

// Keys and fronts are user text, "__proto__" included.
export const put = (obj, key, value) => Object.defineProperty(obj, key, {
    value, enumerable: true, writable: true, configurable: true,
});

const mergeWord = (item, key, word) => {
    item.keys.push(key);
    item.viewCount += word.viewCount ?? 0;
    Object.entries(word.kanjiViewCounts ?? {}).forEach(([k, n]) => {
        item.kanjiViewCounts = item.kanjiViewCounts ?? {};
        item.kanjiViewCounts[k] = (item.kanjiViewCounts[k] ?? 0) + n;
    });
    // Unscheduled items show furigana, so only `true` overrides anything.
    if (word.useKanji === true) item.useKanji = true;
};

export const newItem = ({ keys = [], reading, gloss, origin = 'user', ...rest } = {}) => ({
    keys: [...keys],
    ...(reading ? { reading } : {}),
    gloss: gloss ?? keys.join(', '),
    kind: 'word',
    origin,
    viewCount: 0,
    ...rest,
    base: null,
    ...EMPTY_STATE,
});

/**
 * Version 1 stored {words: {english: {native, ruby, viewCount, kanjiViewCounts, useKanji}}}.
 * Words with the same native and reading become one item with several keys, their counts
 * added up; a native already taken with another reading gets "#reading" (or "#english").
 * No reviews are invented from view counts: items start unscheduled.
 */
export const migrate = stored => {
    if (!stored || stored.version === VERSION) return stored;
    const items = {};
    Object.entries(stored.words ?? {}).forEach(([key, word]) => {
        if (!word || typeof word !== 'object' || !word.native) return;
        const reading = word.ruby || undefined;
        const taken = Object.hasOwn(items, word.native) && items[word.native];
        let id = word.native;
        if (taken && taken.reading !== reading) id = `${word.native}#${reading ?? key}`;
        if (!Object.hasOwn(items, id)) put(items, id, newItem({ reading, gloss: '' }));
        mergeWord(items[id], key, word);
    });
    Object.values(items).forEach(item => {
        item.gloss = item.keys.join(', ');
    });
    const { words, ...rest } = stored;
    return { ...rest, version: VERSION, items };
};

// Only explicit grades can take furigana away: weak passes stop below the threshold anyway.
const kanjiByStability = item => Boolean(item.confirmed) && (item.stability ?? 0) >= RUBY_UNTIL_DAYS;
const showKanji = item => item.useKanji ?? kanjiByStability(item);

/** The popup's kanji toggle, kept only while it differs from what stability gives. */
export const setKanjiOverride = (item, useKanji) => {
    if (typeof useKanji !== 'boolean') return;
    if (useKanji === kanjiByStability(item)) delete item.useKanji;
    else item.useKanji = useKanji;
};

const itemView = (id, item, withRetired) => ({
    ...(withRetired ? { retired: Boolean(item.retired) } : {}),
    native: front(id),
    ...(item.reading ? { ruby: item.reading } : {}),
    useKanji: showKanji(item),
    item: id,
    viewCount: item.viewCount ?? 0,
    ...(item.kanjiViewCounts ? { kanjiViewCounts: item.kanjiViewCounts } : {}),
    keys: item.keys ?? [],
    ...(item.gloss ? { gloss: item.gloss } : {}),
    confirmed: Boolean(item.confirmed),
    capped: Boolean(item.capped),
    reps: item.reps ?? 0,
    ...(item.queued ? { queued: item.queued } : {}),
    stability: item.stability ?? null,
    difficulty: item.difficulty ?? null,
    last_review: item.last_review ?? null,
    due: item.due ?? null,
});

/** Item id -> what pages display for it. Retired items are left out unless `withRetired`. */
export const itemsView = (data, { withRetired = false } = {}) => {
    const items = {};
    Object.entries(data?.items ?? {}).forEach(([id, item]) => {
        if (!item.retired || withRetired) put(items, id, itemView(id, item, withRetired));
    });
    return items;
};

/** English key -> the ids of its items (from `itemsView`), the one needed most first. */
export const keyItems = items => {
    const byKey = {};
    Object.entries(items).forEach(([id, view]) => view.keys.forEach(key => {
        if (!Object.hasOwn(byKey, key)) put(byKey, key, []);
        byKey[key].push(id);
    }));
    Object.values(byKey).forEach(ids => ids.sort((a, b) => needier(items[a], items[b])));
    return byKey;
};

/**
 * English key -> the item it shows when only one can be: the one needed most. The popup lists
 * retired ones too (`withRetired`), to restore.
 */
export const wordsView = (data, options = {}) => {
    const items = itemsView(data, options);
    const words = {};
    Object.entries(keyItems(items)).forEach(([key, ids]) => put(words, key, items[ids[0]]));
    return words;
};

const MAX_GLOSS = 60;
const senses = text => text.toLowerCase().split(/[,;]/).map(s => s.trim().replace(/^to /, '')).filter(Boolean);

/** An item as the rewrite prompt offers it; the gloss only when it says more than the keys. */
export const rewriteOption = view => {
    const keys = new Set(view.keys.map(k => k.toLowerCase()));
    const gloss = view.gloss && !senses(view.gloss).every(s => keys.has(s)) ? view.gloss.slice(0, MAX_GLOSS) : undefined;
    return { item: view.item, native: view.native, ...(view.ruby ? { ruby: view.ruby } : {}), ...(gloss ? { gloss } : {}) };
};

// 0: due, 1: never reviewed, 2: not due yet; then least retrievable.
const urgency = (word, now) => {
    const r = retrievability(word, now);
    if (r === null) return [1, 0];
    return [Date.parse(word.due) <= now ? 0 : 2, r];
};

const needier = (a, b, now = Date.now()) => {
    if (Boolean(a.retired) !== Boolean(b.retired)) return a.retired ? 1 : -1;
    const [ga, ra] = urgency(a, now);
    const [gb, rb] = urgency(b, now);
    return ga - gb || ra - rb;
};

/** Keys that may be shown now, most wanted first: every active item, ordered by its schedule. */
export const eligibleKeys = ({ words }, now = Date.now()) => {
    const ranked = new Map(Object.entries(words).map(([key, w]) => [key, urgency(w, now)]));
    return [...ranked.keys()].sort((a, b) => {
        const [ga, ra] = ranked.get(a);
        const [gb, rb] = ranked.get(b);
        return ga - gb || ra - rb || (a < b ? -1 : a > b ? 1 : 0);
    });
};

// What rendering and rewrites use; schedules only order the items.
const DISPLAY_FIELDS = ['native', 'ruby', 'useKanji', 'gloss', 'keys'];

/** Everything about `data` that shows on pages, as a string; equal strings render alike. */
const displaySignature = data => JSON.stringify([
    data?.settings ?? {},
    Object.entries(itemsView(data))
        .map(([id, w]) => [id, ...DISPLAY_FIELDS.map(f => w[f] ?? null)])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
]);

// cyrb53: 53 bits, so tabs can trust equal stamps.
export const hash53 = str => {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
};

/** A stamp of what `data` displays, stored with it so tabs compare stamps, not decks. */
export const displayStamp = data => hash53(displaySignature(data));

