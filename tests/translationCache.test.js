import { jest } from '@jest/globals';
import {
    decisionKey,
    getDecision,
    setDecision,
    claimPending,
    getPending,
    settlePending,
    loadCache,
    CACHE_EXPIRY_MS,
} from '../src/lib/translationCache.js';

const candidates = [{ key: 'one', start: 4 }, { key: 'cat', start: 8 }];

describe('decisionKey', () => {
    test('depends only on the sentence and its own candidates', () => {
        const a = decisionKey('I have one cat.', candidates);
        expect(decisionKey('I have one cat.', [...candidates].reverse())).toBe(a);
        expect(decisionKey('I have one cat.', candidates.slice(1))).not.toBe(a);
        expect(decisionKey('I have one dog.', candidates)).not.toBe(a);
    });
});

describe('decision cache', () => {
    test('stores and expires decisions, ignoring legacy entries', async () => {
        const now = Date.now();
        browser.storage.local.get.mockResolvedValue({
            translationCache: {
                legacy: { text: 'old rewritten sentence', timestamp: now },
                stale: { keep: [0], timestamp: now - CACHE_EXPIRY_MS - 1 },
                fresh: { keep: [1], timestamp: now },
            },
        });
        await loadCache();
        expect(getDecision('legacy')).toBeNull();
        expect(getDecision('stale')).toBeNull();
        expect(getDecision('fresh')).toEqual([1]);

        setDecision('k', [0, 2]);
        expect(getDecision('k')).toEqual([0, 2]);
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

    test('setDecision settles a pending entry', async () => {
        claimPending('q');
        const waiting = getPending('q');
        setDecision('q', [1]);
        await expect(waiting).resolves.toEqual([1]);
    });

    test('settling an unknown key is a no-op', () => {
        expect(() => settlePending('nope', null)).not.toThrow();
    });
});
