import { jest } from '@jest/globals';
import {
    rewriteKey,
    getRewrite,
    setRewrite,
    claimPending,
    getPending,
    settlePending,
    CACHE_EXPIRY_MS,
} from '../src/lib/translationCache.js';
import { PROMPT_VERSION } from '../src/lib/rewrite.js';

const candidates = [{ key: 'one', start: 4 }, { key: 'cat', start: 8 }];

describe('rewriteKey', () => {
    test('depends only on the sentence, its candidates and their words, the grammar level, language, prompt and model', () => {
        const cat = (extra = {}) => ({ cat: [{ item: '猫', native: '猫', ...extra }] });
        const a = rewriteKey('I have one cat.', candidates, 0);
        expect(rewriteKey('I have one cat.', [...candidates].reverse(), 0)).toBe(a);
        expect(rewriteKey('I have one cat.', candidates.slice(1), 0)).not.toBe(a);
        expect(rewriteKey('I have one dog.', candidates, 0)).not.toBe(a);
        expect(rewriteKey('I have one cat.', candidates, 1)).not.toBe(a);
        expect(rewriteKey('I have one cat.', candidates, 0, cat())).not.toBe(a);
        expect(rewriteKey('I have one cat.', candidates, 0, cat({ ruby: 'ねこ' })))
            .not.toBe(rewriteKey('I have one cat.', candidates, 0, cat({ ruby: 'びょう' })));
        expect(rewriteKey('I have one cat.', candidates, 0, cat({ gloss: 'a pet' }))).not.toBe(rewriteKey('I have one cat.', candidates, 0, cat()));
        expect(rewriteKey('I have one cat.', candidates, 0, cat(), 'ja')).not.toBe(rewriteKey('I have one cat.', candidates, 0, cat(), 'zh'));
        expect(rewriteKey('I have one cat.', candidates, 0, cat(), 'ja', 'anthropic/claude-haiku-5-5'))
            .not.toBe(rewriteKey('I have one cat.', candidates, 0, cat(), 'ja', 'anthropic/claude-sonnet-5-5'));
        expect(a).toContain(String(PROMPT_VERSION));
    });

    test('the order the words are ranked in does not change it', () => {
        const a = [{ item: '時間', native: '時間' }, { item: '回', native: '回' }];
        const ranked = list => candidates.map(c => (c.key === 'cat' ? { ...c, key: 'time', items: list.map(o => o.item) } : c));
        expect(rewriteKey('I have one cat.', ranked(a), 0, { time: a })).toBe(rewriteKey('I have one cat.', ranked([...a].reverse()), 0, { time: [...a].reverse() }));
    });

    test('a second word for a key, or one blocked in the sentence, changes it', () => {
        const one = { cat: [{ item: '猫', native: '猫' }] };
        const two = { cat: [...one.cat, { item: 'ネコ', native: 'ネコ' }] };
        expect(rewriteKey('I have one cat.', candidates, 0, two)).not.toBe(rewriteKey('I have one cat.', candidates, 0, one));
        const blocked = candidates.map(c => (c.key === 'cat' ? { ...c, items: ['猫'] } : c));
        expect(rewriteKey('I have one cat.', blocked, 0, two)).toBe(rewriteKey('I have one cat.', candidates, 0, one));
    });
});

describe('decision cache', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const freshModule = () => {
        let mod;
        jest.isolateModules(() => { mod = require('../src/lib/translationCache.js'); });
        return mod;
    };

    const backedBy = store => {
        browser.storage.local.get.mockImplementation(async keys => (keys === null
            ? { ...store }
            : Object.fromEntries([].concat(keys).filter(k => k in store).map(k => [k, store[k]]))));
        browser.storage.local.set.mockImplementation(async update => Object.assign(store, update));
        browser.storage.local.remove.mockImplementation(async keys => [].concat(keys).forEach(k => delete store[k]));
    };

    test('round-trips through storage, evicting stale entries and the legacy blob', async () => {
        const key = rewriteKey('I eat.', [], 0);
        const old = { key: rewriteKey('old', [], 0), segments: [{ t: 'a' }], timestamp: Date.now() - CACHE_EXPIRY_MS - 1 };
        // Stored before the index: found once by reading everything.
        const store = { ja: { words: {} }, translationCache: {}, 'rw:old': old };
        backedBy(store);
        const writer = freshModule();
        writer.setRewrite(key, [{ t: 'b' }]);
        await writer.loadCache();
        expect(browser.storage.local.get).toHaveBeenCalledWith(null);
        expect(browser.storage.local.remove).toHaveBeenCalledWith('translationCache');
        await jest.advanceTimersByTimeAsync(1000);
        expect(store).not.toHaveProperty(['rw:old']);
        expect(store.rwIndex).toHaveLength(1);

        browser.storage.local.get.mockClear();
        const reader = freshModule();
        await reader.loadCache();
        expect(browser.storage.local.get).not.toHaveBeenCalledWith(null);
        expect(browser.storage.local.get.mock.calls.flatMap(([k]) => [].concat(k))).toEqual(['rwIndex', ...store.rwIndex]);
        expect(reader.getRewrite(key)).toEqual([{ t: 'b' }]);
    });

    test('writes only changed entries, under their own keys', async () => {
        const key = rewriteKey('I eat.', [{ key: 'eat', start: 2 }], 0);
        setRewrite(key, [{ t: 'c' }]);
        expect(getRewrite(key)).toEqual([{ t: 'c' }]);
        expect(browser.storage.local.set).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1000);
        expect(browser.storage.local.set).toHaveBeenCalledTimes(1);
        const [{ rwIndex, ...written }] = browser.storage.local.set.mock.calls[0];
        expect(Object.values(written)).toEqual([expect.objectContaining({ key, segments: [{ t: 'c' }] })]);
        expect(Object.keys(written)[0]).toMatch(/^rw:/);
        expect(rwIndex).toEqual(Object.keys(written));
    });

    test('a colliding hash never serves another sentence', () => {
        // 31·h + c: "Aa" and "BB" hash alike.
        const a = rewriteKey('Aa', [], 0);
        const b = rewriteKey('BB', [], 0);
        setRewrite(a, [{ t: 'Aa' }]);
        expect(getRewrite(b)).toBeNull();
    });
});

describe('pending decisions', () => {
    test('claimPending dedups and settlePending always resolves', async () => {
        expect(claimPending('p', 'a')).toBe(true);
        expect(claimPending('p', 'b')).toBe(false);
        const waiting = getPending('p');
        settlePending('p', null);
        await expect(waiting).resolves.toBeNull();
        expect(getPending('p')).toBeUndefined();
    });

    test('setRewrite settles a pending entry', async () => {
        claimPending('q', 'a');
        const waiting = getPending('q');
        setRewrite('q', [{ t: 'd' }]);
        await expect(waiting).resolves.toEqual([{ t: 'd' }]);
    });

    test('settling an unknown key is a no-op', () => {
        expect(() => settlePending('nope', null)).not.toThrow();
    });
});
