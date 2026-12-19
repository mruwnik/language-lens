// FSRS-6 scheduling as a pure fold over one item's events, mirroring the server's
// local_mcp/lib/srs.py (py-fsrs, no learning steps, no fuzz). tests/fixtures/srs_vectors.json
// pins the two together. Written out rather than using ts-fsrs because the fold builds cards
// directly (lookups, weak-pass blends) and must count days and round exactly as py-fsrs does.

const W = [
    0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796,
    1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];
const RETENTION = 0.9;
const MAX_INTERVAL = 36500;
const DECAY = -W[20];
const FACTOR = 0.9 ** (1 / DECAY) - 1;
const DAY_MS = 86400000;
const ROLLOVER_MS = 4 * 3600000;

// Weak passes: a word seen in a sentence that gives its meaning away is weak evidence, so it
// moves stability only part way and can't mature an item on its own.
export const ALPHA = 0.15;
export const WEAK_CAP_DAYS = 30;

const AGAIN = 1, HARD = 2, GOOD = 3, EASY = 4;
const FAIL = new Set(['asked', 'misused', 'again']);
const GRADE = { used: GOOD, hard: HARD, good: GOOD, easy: EASY, known: EASY };
const WEAK = new Set(['recognized']);
const FLAGS = { retire: true, restore: false };

const clampD = d => Math.min(Math.max(d, 1), 10);
const clampS = s => Math.max(s, 0.001);
const initS = rating => clampS(W[rating - 1]);
const initD = rating => W[4] - Math.E ** (W[5] * (rating - 1)) + 1;

// Python's round() is half-to-even.
const roundHalfEven = x => {
    const r = Math.round(x);
    return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
};

const interval = s => Math.min(Math.max(roundHalfEven((s / FACTOR) * (RETENTION ** (1 / DECAY) - 1)), 1), MAX_INTERVAL);

// py-fsrs counts whole 24h periods (timedelta.days, a floor).
const elapsedDays = (from, to) => Math.floor((to - from) / DAY_MS);

const r = (card, at) => (1 + FACTOR * Math.max(0, elapsedDays(card.last, at)) / card.s) ** DECAY;

const nextD = (d, rating) => {
    const delta = -(W[6] * (rating - 3));
    const damped = d + (10 - d) * delta / 9;
    return clampD(W[7] * initD(EASY) + (1 - W[7]) * damped);
};

const shortTermS = (s, rating) => {
    let inc = Math.E ** (W[17] * (rating - 3 + W[18])) * s ** -W[19];
    if (rating !== AGAIN) inc = Math.max(inc, 1);
    return clampS(s * inc);
};

const forgetS = (d, s, rr) => Math.min(
    W[11] * d ** -W[12] * ((s + 1) ** W[13] - 1) * Math.E ** ((1 - rr) * W[14]),
    s / Math.E ** (W[17] * W[18]),
);

const recallS = (d, s, rr, rating) => s * (
    1 + Math.E ** W[8] * (11 - d) * s ** -W[9] * (Math.E ** ((1 - rr) * W[10]) - 1)
        * (rating === HARD ? W[15] : 1) * (rating === EASY ? W[16] : 1));

const scheduled = (s, d, at) => ({ s, d, last: at, due: at + interval(s) * DAY_MS });

/** card: {s, d, last, due} (ms) or null for a new card. */
const review = (card, rating, at) => {
    if (!card) return scheduled(initS(rating), clampD(initD(rating)), at);
    const s = elapsedDays(card.last, at) < 1
        ? shortTermS(card.s, rating)
        : clampS(rating === AGAIN ? forgetS(card.d, card.s, r(card, at)) : recallS(card.d, card.s, r(card, at), rating));
    return scheduled(s, nextD(card.d, rating), at);
};

const weakPass = (card, confirmed, at) => {
    const start = card ?? review(null, AGAIN, at);
    const good = review(card, GOOD, at);
    let s = start.s + ALPHA * (good.s - start.s);
    if (!confirmed) s = Math.min(s, WEAK_CAP_DAYS);
    return scheduled(s, card ? card.d : good.d, at);
};

/** A first-ever fail is learning what the word means, not forgetting it. */
const lookup = at => scheduled(review(null, AGAIN, at).s, review(null, GOOD, at).d, at);

// Offsets beyond milliseconds (Python's microseconds) aren't parsed everywhere.
const instant = ts => Date.parse(String(ts).replace(/(\.\d{3})\d+/, '$1'));

const offsetMs = ts => {
    const m = /([+-])(\d\d):?(\d\d)$/.exec(ts);
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000 : 0;
};

/** The learner's day, in the event's own offset, rolling over at 4am. */
export const localDay = ts => new Date(instant(ts) + offsetMs(ts) - ROLLOVER_MS).toISOString().slice(0, 10);

/** An ISO timestamp in the local offset, which is what decides an event's day. */
export const isoLocal = (date = new Date()) => {
    const off = -date.getTimezoneOffset();
    const local = new Date(date.getTime() + off * 60000).toISOString().slice(0, 19);
    const abs = Math.abs(off);
    const pad = n => String(n).padStart(2, '0');
    return `${local}${off < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};

export const EMPTY_STATE = Object.freeze({
    stability: null, difficulty: null, last_review: null, due: null,
    reps: 0, lapses: 0, confirmed: false, retired: false, capped: false,
});

const toCard = state => (state?.stability == null ? null : {
    s: state.stability, d: state.difficulty, last: instant(state.last_review), due: instant(state.due),
});

const iso = ms => new Date(ms).toISOString();

/**
 * Folds events ({event, ts}) onto `base` (a state from this fold or the server, or none).
 * Sorted by instant, keeping arrival order for ties. One verdict per local day: any fail,
 * else the first explicit grade, else a weak pass. Folding a run of whole days into a base
 * and then the rest gives the same state as folding everything.
 */
export const fold = (events, base = null) => {
    const ordered = events
        .map((e, i) => ({ ...e, at: instant(e.ts), i }))
        .sort((a, b) => a.at - b.at || a.i - b.i);
    let retired = base?.retired ?? false;
    const byDay = new Map();
    ordered.forEach(e => {
        if (e.event in FLAGS) {
            retired = FLAGS[e.event];
            return;
        }
        const day = localDay(e.ts);
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(e);
    });

    let card = toCard(base);
    let reps = base?.reps ?? 0;
    let lapses = base?.lapses ?? 0;
    let confirmed = base?.confirmed ?? false;
    byDay.forEach(day => {
        const fail = day.find(e => FAIL.has(e.event));
        const grade = day.find(e => e.event in GRADE);
        const weak = day.find(e => WEAK.has(e.event));
        if (fail) {
            if (card) lapses++;
            card = card ? review(card, AGAIN, fail.at) : lookup(fail.at);
            confirmed = false;
        } else if (grade) {
            card = review(card, GRADE[grade.event], grade.at);
            confirmed = true;
            reps++;
        } else if (weak) {
            card = weakPass(card, confirmed, weak.at);
            reps++;
        }
    });

    if (!card) return { ...EMPTY_STATE, retired };
    return {
        stability: card.s,
        difficulty: card.d,
        last_review: iso(card.last),
        due: iso(card.due),
        reps,
        lapses,
        confirmed,
        retired,
        capped: !confirmed && card.s >= WEAK_CAP_DAYS,
    };
};

/** Probability of recall at `now` (ms), or null for an item never reviewed. */
export const retrievability = (state, now) => {
    const card = toCard(state);
    return card ? r(card, now) : null;
};

export const EVENTS = ['seen', ...FAIL, ...Object.keys(GRADE), ...WEAK, ...Object.keys(FLAGS)];
