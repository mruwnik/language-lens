// fixtures/srs_vectors.json is the server's contract (local-mcp tests/srs_vectors.json, branch
// learn-fsrs at 052368e). Refresh it with:
//   git -C ../local-mcp show learn-fsrs:tests/srs_vectors.json > tests/fixtures/srs_vectors.json
import { fold, localDay, retrievability, isoLocal, WEAK_CAP_DAYS } from '../src/lib/fsrs.js';

const vectors = require('./fixtures/srs_vectors.json');

const sameInstant = (a, b) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b));

// Vectors that reach the weak-pass cap, which is now 14 days here and still 30 in the fixture
// until the server's vectors are regenerated; checked against local expectations below.
const AT_CAP = new Set(['weak_only_reaches_cap', 'explicit_lifts_cap', 'lapse_reimposes_cap']);

// Bit-exact: the same formulas in the same operation order as py-fsrs.
describe('contract vectors', () => {
    test.each(vectors.filter(v => !AT_CAP.has(v.name)).map(v => [v.name, v]))('%s', (_, { events, expect: want }) => {
        const got = fold(events);
        expect(got.stability).toBe(want.stability);
        expect(got.difficulty).toBe(want.difficulty);
        expect(sameInstant(got.last_review, want.last_review)).toBe(true);
        expect(sameInstant(got.due, want.due)).toBe(true);
        const { reps, lapses, confirmed, retired, capped } = got;
        expect({ reps, lapses, confirmed, retired, capped })
            .toEqual({ reps: want.reps, lapses: want.lapses, confirmed: want.confirmed, retired: want.retired, capped: want.capped });
    });
});

describe('weak passes stop at 14 days, below the 21-day furigana fade, until confirmed', () => {
    const vector = name => vectors.find(v => v.name === name).events;

    test('weak passes alone reach the cap and stay there', () => {
        expect(WEAK_CAP_DAYS).toBe(14);
        const got = fold(vector('weak_only_reaches_cap'));
        expect(got).toMatchObject({ stability: 14, confirmed: false, capped: true });
    });

    test('an explicit grade lifts it; a lapse puts it back', () => {
        const lifted = fold(vector('explicit_lifts_cap'));
        expect(lifted).toMatchObject({ confirmed: true, capped: false });
        expect(lifted.stability).toBeGreaterThan(14);
        const lapsed = fold(vector('lapse_reimposes_cap'));
        expect(lapsed.confirmed).toBe(false);
        expect(lapsed.stability).toBeLessThanOrEqual(14);
    });
});

test('folding a prefix into a base state gives the same result as folding everything', () => {
    vectors.forEach(({ events }) => {
        const days = [...new Set(events.map(e => localDay(e.ts)))];
        if (days.length < 2) return;
        const cut = events.findIndex(e => localDay(e.ts) === days[1]);
        const whole = fold(events);
        const split = fold(events.slice(cut), fold(events.slice(0, cut)));
        expect(split.stability).toBe(whole.stability);
        expect(split.due).toBe(whole.due);
        expect(split.reps).toBe(whole.reps);
    });
});

test('the day rolls over at 4am in the event\'s own offset', () => {
    expect(localDay('2026-01-02T03:59:00+09:00')).toBe('2026-01-01');
    expect(localDay('2026-01-02T04:00:00+09:00')).toBe('2026-01-02');
    expect(localDay('2026-01-02T01:00:00Z')).toBe('2026-01-01');
});

test('retrievability counts whole days since the last review', () => {
    const state = fold([{ event: 'good', ts: '2026-11-05T12:00:00+01:00' }]);
    expect(retrievability(state, Date.parse('2026-11-06T10:00:00Z'))).toBe(1);
    expect(retrievability(state, Date.parse('2026-11-07T11:00:00Z'))).toBeCloseTo(0.9095, 4); // two whole days of S = 2.3065
    expect(retrievability(fold([]), Date.now())).toBeNull();
});

test('isoLocal keeps the local offset so the day is the learner\'s', () => {
    const iso = isoLocal(new Date('2026-11-05T11:00:00Z'));
    expect(Date.parse(iso)).toBe(Date.parse('2026-11-05T11:00:00Z'));
    expect(iso).toMatch(/[+-]\d\d:\d\d$/);
});
