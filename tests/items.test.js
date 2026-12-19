import { migrate, wordsView, itemsView, keyItems, rewriteOption, eligibleKeys, front, RUBY_UNTIL_DAYS } from '../src/lib/items.js';
import { withDefaults } from '../src/lib/languageData.js';

const old = {
    settings: { showKanji: true },
    words: {
        I: { native: '私', ruby: 'わたし', viewCount: 2, kanjiViewCounts: { 私: 2 } },
        me: { native: '私', ruby: 'わたし', viewCount: 3, kanjiViewCounts: { 私: 1 }, useKanji: true },
        way: { native: '方', ruby: 'かた', viewCount: 1 },
        direction: { native: '方', ruby: 'ほう' },
        broken: { ruby: 'x' },
    },
};

describe('migrate', () => {
    test('English-keyed words become items keyed by their native front, losing nothing', () => {
        const data = migrate(old);
        expect(data.version).toBe(2);
        expect(data.settings).toEqual({ showKanji: true });
        expect(Object.keys(data.items).sort()).toEqual(['方', '方#ほう', '私']);
        expect(data.items['私']).toMatchObject({
            keys: ['I', 'me'], reading: 'わたし', gloss: 'I, me', kind: 'word', origin: 'user',
            viewCount: 5, kanjiViewCounts: { 私: 3 }, useKanji: true, base: null, stability: null,
        });
        expect(data.items['方']).toMatchObject({ keys: ['way'], reading: 'かた', viewCount: 1 });
        expect(migrate({ words: { x: { native: 'x', useKanji: false } } }).items.x).not.toHaveProperty('useKanji');
        expect(data.items['方#ほう']).toMatchObject({ keys: ['direction'], reading: 'ほう', viewCount: 0 });
        expect(data).not.toHaveProperty('words');
    });

    test('is idempotent and leaves nothing stored as nothing', () => {
        const once = migrate(old);
        expect(migrate(once)).toBe(once);
        expect(migrate(undefined)).toBeUndefined();
    });

    test('defaults arrive migrated', () => {
        const data = withDefaults('ja', undefined);
        expect(data.version).toBe(2);
        expect(Object.values(data.items).every(i => i.keys.length)).toBe(true);
        expect(withDefaults('xx', undefined)).toMatchObject({ version: 2, items: {} });
    });
});

describe('wordsView', () => {
    const items = migrate(old).items;

    test('every key of every active item, with the front as native and the reading as ruby', () => {
        const words = wordsView({ items });
        expect(Object.keys(words).sort()).toEqual(['I', 'direction', 'me', 'way']);
        expect(words.direction).toMatchObject({ native: '方', ruby: 'ほう', item: '方#ほう' });
        expect(front('方#ほう')).toBe('方');
    });

    test('retired items are not shown', () => {
        const words = wordsView({ items: { ...items, '方': { ...items['方'], retired: true } } });
        expect(words).not.toHaveProperty('way');
    });

    test('furigana go once a confirmed stability passes the threshold, unless overridden', () => {
        const item = { keys: ['cat'], reading: 'ねこ', stability: RUBY_UNTIL_DAYS, confirmed: true };
        expect(wordsView({ items: { 猫: item } }).cat.useKanji).toBe(true);
        expect(wordsView({ items: { 猫: { ...item, confirmed: false } } }).cat.useKanji).toBe(false);
        expect(wordsView({ items: { 猫: { ...item, stability: 3 } } }).cat.useKanji).toBe(false);
        expect(wordsView({ items: { 猫: { ...item, useKanji: false } } }).cat.useKanji).toBe(false);
    });
});

describe('several items for one key', () => {
    const now = Date.now();
    const items = {
        時間: { keys: ['time'], reading: 'じかん', gloss: 'time', stability: 5, last_review: new Date(now - 864e5).toISOString(), due: new Date(now + 4 * 864e5).toISOString() },
        回: { keys: ['time', 'times'], reading: 'かい', gloss: 'times, an occurrence' },
        時: { keys: ['time'], reading: 'とき', retired: true },
    };

    test('a key lists every active item, the one needed most first; wordsView shows that one', () => {
        const view = itemsView({ items });
        expect(Object.keys(view)).toEqual(['時間', '回']);
        expect(keyItems(view)).toEqual({ time: ['回', '時間'], times: ['回'] });
        expect(wordsView({ items }).time.item).toBe('回');
    });

    test('the prompt gets a gloss only when it says more than the keys', () => {
        const view = itemsView({ items });
        expect(rewriteOption(view['時間'])).toEqual({ item: '時間', native: '時間', ruby: 'じかん' });
        expect(rewriteOption(view['回'])).toEqual({ item: '回', native: '回', ruby: 'かい', gloss: 'times, an occurrence' });
        expect(rewriteOption({ ...view['時間'], keys: ['stop'], gloss: 'to stop' }).gloss).toBeUndefined();
    });
});

describe('eligibleKeys', () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    const reviewed = (days, stability) => ({
        stability, difficulty: 5,
        last_review: new Date(now - days * 864e5).toISOString(),
        due: new Date(now - days * 864e5 + stability * 864e5).toISOString(),
    });
    const words = {
        fresh: { native: 'a' },
        overdue: { native: 'b', ...reviewed(10, 2) },
        slightlyDue: { native: 'c', ...reviewed(3, 2) },
        notDue: { native: 'd', ...reviewed(1, 20) },
        alsoNew: { native: 'e' },
    };

    test('due items, least retrievable first, then new ones, then the rest', () => {
        expect(eligibleKeys({ words }, now)).toEqual(['overdue', 'slightlyDue', 'alsoNew', 'fresh', 'notDue']);
    });
});
