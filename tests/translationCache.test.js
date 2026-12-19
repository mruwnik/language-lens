import { jest } from '@jest/globals';
import {
    rewriteKey,
    getRewrite,
    setRewrite,
    claimPending,
    getPending,
    settlePending,
    loadCache,
    CACHE_EXPIRY_MS,
} from '../src/lib/translationCache.js';

const candidates = [{ key: 'one', start: 4 }, { key: 'cat', start: 8 }];

describe('rewriteKey', () => {
    test('depends only on the sentence, its own candidates and the grammar level', () => {
        const a = rewriteKey('I have one cat.', candidates, 0);
        expect(rewriteKey('I have one cat.', [...candidates].reverse(), 0)).toBe(a);
        expect(rewriteKey('I have one cat.', candidates.slice(1), 0)).not.toBe(a);
        expect(rewriteKey('I have one dog.', candidates, 0)).not.toBe(a);
        expect(rewriteKey('I have one cat.', candidates, 1)).not.toBe(a);
        expect(rewriteKey('I have one cat.', candidates, 0, { cat: { native: '猫' } })).not.toBe(a);
        expect(rewriteKey('I have one cat.', candidates, 0, { cat: { native: '猫', ruby: 'ねこ' } }))
            .not.toBe(rewriteKey('I have one cat.', candidates, 0, { cat: { native: '猫', ruby: 'びょう' } }));
    });
});

describe('decision cache', () => {
    test('stores and expires decisions, ignoring legacy entries', async () => {
        const now = Date.now();
        browser.storage.local.get.mockResolvedValue({
            translationCache: {
                legacy: { text: 'old rewritten sentence', timestamp: now },
                stale: { segments: [{ t: 'a' }], timestamp: now - CACHE_EXPIRY_MS - 1 },
                fresh: { segments: [{ t: 'b' }], timestamp: now },
            },
        });
        await loadCache();
        expect(getRewrite('legacy')).toBeNull();
        expect(getRewrite('stale')).toBeNull();
        expect(getRewrite('fresh')).toEqual([{ t: 'b' }]);

        setRewrite('k', [{ t: 'c' }]);
        expect(getRewrite('k')).toEqual([{ t: 'c' }]);
    });
});

describe('pending decisions', () => {
    test('claimPending dedups and settlePending always resolves', async () => {
        expect(claimPending('p')).toBe(true);
        expect(claimPending('p')).toBe(false);
        const waiting = getPending('p');
        settlePending('p', null);
        await expect(waiting).resolves.toBeNull();
        expect(getPending('p')).toBeUndefined();
    });

    test('setRewrite settles a pending entry', async () => {
        claimPending('q');
        const waiting = getPending('q');
        setRewrite('q', [{ t: 'd' }]);
        await expect(waiting).resolves.toEqual([{ t: 'd' }]);
    });

    test('settling an unknown key is a no-op', () => {
        expect(() => settlePending('nope', null)).not.toThrow();
    });
});
