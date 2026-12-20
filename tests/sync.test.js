import { jest } from '@jest/globals';
import { fold } from '../src/lib/fsrs.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const SERVER = 'https://pi.example';

let storage;
let sync;
let server;

// The server's /learn/sync rules (local_mcp/lib/learn.py) in miniature.
const fakeServer = () => {
    const s = { items: {}, events: [], seq: 0, budget: 5, refuse: new Set(), token: 'A1', refreshToken: 'R1', bodies: [], refreshes: 0 };
    s.put = (item, fields = {}, events = []) => {
        s.items[item] = { item, keys: [], reading: null, gloss: null, kind: 'word', ...fields };
        events.forEach(e => s.events.push({ id: `seed-${s.events.length}`, item, ...e }));
        s.items[item] = { ...s.items[item], ...fold(s.events.filter(e => e.item === item)), seq: ++s.seq };
    };
    const apply = e => {
        if (s.refuse.has(e.item)) return { error: 'keys must be a list of strings' };
        let row = s.items[e.item];
        const auto = e.source === 'lens';
        if (!row && Object.keys(s.items).some(k => k.startsWith(`${e.item}#`))) {
            return { error: 'ambiguous', candidates: Object.keys(s.items).filter(k => k.startsWith(`${e.item}#`)) };
        }
        if (row && auto && e.reading && row.reading && e.reading !== row.reading) {
            return { error: 'conflict', field: 'reading', server: row.reading };
        }
        if (!row) {
            if (auto && s.budget <= 0) return { error: 'budget' };
            if (auto) s.budget--;
            row = s.items[e.item] = { item: e.item, keys: [], reading: null, gloss: null, kind: null };
        }
        ['reading', 'gloss', 'kind', 'note'].forEach(f => {
            if (e[f] != null && (!auto || !row[f])) row[f] = e[f];
        });
        if (e.keys) row.keys = auto ? [...new Set([...row.keys, ...e.keys])] : e.keys;
        if (e.event && !s.events.some(x => x.id === e.id)) s.events.push(e);
        Object.assign(row, fold(s.events.filter(x => x.item === e.item)), { seq: ++s.seq });
        return null;
    };
    global.fetch = jest.fn(async (url, init) => {
        const respond = (status, body) => ({ ok: status < 400, status, json: async () => body });
        if (url === `${SERVER}/token`) {
            s.refreshes++;
            const form = Object.fromEntries(new URLSearchParams(init.body));
            if (form.refresh_token !== s.refreshToken) return respond(401, { error: 'invalid_grant' });
            s.token = `A${s.refreshes + 1}`;
            s.refreshToken = `R${s.refreshes + 1}`;
            return respond(200, { access_token: s.token, refresh_token: s.refreshToken });
        }
        if (s.offline) throw new TypeError('Failed to fetch');
        if (init.headers.Authorization !== `Bearer ${s.token}`) return respond(401, { error: 'invalid_token' });
        const body = JSON.parse(init.body);
        s.bodies.push(body);
        const rejected = [];
        body.events.forEach(e => {
            const r = apply(e);
            if (r) rejected.push({ id: e.id, item: e.item, ...r });
        });
        return respond(200, {
            items: Object.values(s.items).filter(i => i.seq > body.cursor).sort((a, b) => a.seq - b.seq),
            cursor: s.seq,
            rejected,
            config: { new_per_day: 5, new_today: 5 - s.budget, new_allowed: s.budget, young: 0 },
        });
    });
    return s;
};

beforeEach(() => {
    jest.resetModules();
    storage = {
        lastLanguage: 'ja',
        ja: {
            settings: {},
            words: {
                cat: { native: '猫', ruby: 'ねこ', viewCount: 4 },
                way: { native: '方', ruby: 'ほう' },
                I: { native: '私', ruby: 'わたし' },
            },
        },
        syncSettings: { enabled: true, server: SERVER, decks: {} },
        syncAuth: { baseUrl: SERVER, token_endpoint: `${SERVER}/token`, client_id: 'cid', access_token: 'A1', refresh_token: 'R1' },
    };
    global.browser = {
        storage: {
            local: {
                get: jest.fn(async keys => {
                    await tick();
                    const list = Array.isArray(keys) ? keys : [keys];
                    return Object.fromEntries(list.filter(k => k in storage).map(k => [k, JSON.parse(JSON.stringify(storage[k]))]));
                }),
                set: jest.fn(async update => {
                    await tick();
                    Object.assign(storage, JSON.parse(JSON.stringify(update)));
                }),
                remove: jest.fn(async keys => { [].concat(keys).forEach(k => delete storage[k]); }),
            },
        },
    };
    server = fakeServer();
    sync = require('../src/background/sync.js');
});

const store = () => require('../src/background/vocabStore.js');
// The login lives in IndexedDB; the one in storage.local above is moved there on first read.
const auth = () => require('../src/lib/secrets.js').getSecret('syncAuth');
const items = () => Object.fromEntries(Object.entries(storage.ja.items).map(([id, i]) => [id, { ...i, ...storage[`state:ja:${id}`] }]));
const queued = () => Object.keys(storage).filter(k => k.startsWith('outbox:ja:')).sort().flatMap(k => storage[k]);

test('off unless enabled with a server', async () => {
    storage.syncSettings.enabled = false;
    expect(await sync.syncAll()).toEqual({ state: 'off' });
    expect(fetch).not.toHaveBeenCalled();
});

test('first sync joins existing server items, tags a different word, uploads the rest and drains the outbox', async () => {
    server.put('猫', { reading: 'ねこ', keys: ['cat'], gloss: 'cat' }, [{ event: 'good', ts: '2026-12-01T12:00:00+09:00' }]);
    server.put('方', { reading: 'かた', keys: ['person'] });
    await store().recordEvents('ja', [
        { item: '方', event: 'recognized', ts: '2026-12-18T12:00:00+09:00' },
        { item: '私', event: 'asked', ts: '2026-12-18T12:01:00+09:00' },
        { item: '私', event: 'good', ts: '2026-12-19T12:01:00+09:00', source: 'lens-review' },
    ]);

    const status = await sync.syncAll();
    expect(status).toMatchObject({ state: 'ok', results: { ja: { state: 'ok', deck: 'ja', config: { new_allowed: 3 } } } });

    // The first request only pulls.
    expect(server.bodies[0]).toMatchObject({ deck: 'ja', cursor: 0, events: [] });
    const pushed = server.bodies[1].events;
    expect(pushed.filter(e => !e.event).map(e => [e.item, e.source, e.keys]).sort()).toEqual([
        ['方#ほう', 'lens', ['way']], ['私', 'lens', ['I']],
    ]);
    expect(pushed.filter(e => e.event).map(e => [e.item, e.event, e.reading, e.source])).toEqual([
        ['方#ほう', 'recognized', 'ほう', 'lens'], ['私', 'asked', 'わたし', 'lens'], ['私', 'good', 'わたし', 'lens-review'],
    ]);
    expect(server.budget).toBe(3);

    expect(Object.keys(items()).sort()).toEqual(['方', '方#ほう', '猫', '私']);
    expect(items()['方']).toMatchObject({ keys: ['person'], reading: 'かた', synced: true, origin: 'server' });
    expect(items()['猫']).toMatchObject({ synced: true, viewCount: 4, stability: 2.3065, confirmed: true });
    expect(items()['私']).toMatchObject({ synced: true, confirmed: true });
    expect(queued()).toEqual([]);
    expect(storage.ja.sync).toMatchObject({ server: SERVER, deck: 'ja', cursor: server.seq, config: { new_allowed: 3 } });
});

test('words the user chose that hit the budget are created again as explicit edits; automatic ones wait', async () => {
    server.budget = 0;
    await store().recordEvents('ja', [{ item: '私', event: 'good', ts: '2026-12-19T12:00:00+09:00' }]);
    storage.ja.items['猫'].origin = 'auto';
    await sync.syncAll();
    const created = server.bodies.flatMap(b => b.events).filter(e => !e.event).map(e => [e.item, e.source]);
    expect(created).toEqual(expect.arrayContaining([['私', 'lens'], ['私', 'lens-edit'], ['猫', 'lens']]));
    expect(created).not.toContainEqual(['猫', 'lens-edit']);
    expect(server.items['私']).toMatchObject({ keys: ['I'], reps: 1 });
    expect(server.items).not.toHaveProperty('猫');
    expect(items()['私']).toMatchObject({ synced: true });
    expect(queued()).toEqual([]);
});

test('a local key the server lacks is added automatically, not replacing the server\'s', async () => {
    server.put('猫', { reading: 'ねこ', keys: ['kitty'] });
    await sync.syncAll();
    expect(server.items['猫'].keys).toEqual(['kitty', 'cat']);
    expect(items()['猫'].keys).toEqual(['kitty', 'cat']);
});

test('the server state replaces the local one; events not yet sent are folded on top', async () => {
    await sync.syncAll();
    server.put('猫', { reading: 'ねこ', keys: ['cat'] }, [{ event: 'known', ts: '2026-12-10T12:00:00+09:00' }]);
    const real = fetch.getMockImplementation();
    fetch.mockImplementationOnce(async (...args) => {
        // An event recorded while the request is in flight stays queued.
        await store().recordEvents('ja', [{ item: '猫', event: 'asked', ts: '2026-12-19T12:00:00+09:00' }]);
        return real(...args);
    });
    await sync.syncLang('ja');
    expect(items()['猫']).toMatchObject({ base: expect.objectContaining({ stability: 8.2956 }), lapses: 1 });
    expect(items()['猫'].stability).toBeLessThan(8.2956);
});

test('rejections: budget stays queued, conflicts on synced items take the server reading, others are dropped', async () => {
    await sync.syncAll();
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    server.items['私'].reading = 'あたし';
    server.items['私'].seq = ++server.seq;
    await store().recordEvents('ja', [{ item: '私', event: 'recognized', ts: '2026-12-19T12:00:00+09:00' }]);
    await sync.syncAll();
    expect(server.events.filter(e => e.item === '私').map(e => e.event)).toContain('recognized');
    expect(items()['私'].reading).toBe('あたし');

    const s = store();
    await s.applySync('ja', {
        sent: ['b', 'x'],
        response: { items: [], cursor: server.seq, rejected: [{ id: 'b', item: '猫', error: 'budget' }, { id: 'x', item: '猫', error: 'unknown event' }] },
        sync: storage.ja.sync,
    });
    expect(errors).toHaveBeenCalledTimes(1);
    errors.mockRestore();
});

test('a creation refused for good is not sent again, nor its events, until the item changes', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    server.refuse.add('私');
    await store().recordEvents('ja', [{ item: '私', event: 'good', ts: '2026-12-19T12:00:00+09:00' }]);
    await sync.syncAll();
    const sentFor = item => server.bodies.flatMap(b => b.events).filter(e => e.item === item);
    expect(sentFor('私').map(e => e.event ?? 'create')).toEqual(['create', 'good']);
    expect(queued().map(e => [e.item, e.event])).toEqual([['私', 'good']]);
    expect(items()['猫']).toMatchObject({ synced: true });

    await sync.syncAll();
    expect(sentFor('私')).toHaveLength(2);

    server.refuse.clear();
    await store().updateVocab('ja', { words: { me: { native: '私', ruby: 'わたし' } } });
    await sync.syncAll();
    expect(sentFor('私').map(e => e.event ?? 'create')).toEqual(['create', 'good', 'create', 'good']);
    expect(items()['私']).toMatchObject({ synced: true, confirmed: true });
    errors.mockRestore();
});

test('a server item adopted while a local edit of it is still queued keeps the edit', async () => {
    await sync.syncAll();
    await store().updateVocab('ja', { words: { kitty: { native: '猫', ruby: 'ねこ' } } });
    const edit = queued().find(e => e.item === '猫' && e.keys);
    expect(edit).toMatchObject({ keys: ['cat', 'kitty'], source: 'lens-edit' });
    // The server changed the item meanwhile; the edit hasn't gone yet.
    await store().applySync('ja', {
        sent: [],
        response: { items: [{ ...server.items['猫'], keys: ['cat', 'puss'], gloss: 'a cat', seq: 99 }], cursor: 99 },
        sync: storage.ja.sync,
    });
    expect(items()['猫']).toMatchObject({ keys: ['cat', 'kitty'], gloss: 'a cat' });
});

test('ambiguous fronts go to the candidate with the same reading', async () => {
    server.put('方#ほう', { reading: 'ほう', keys: ['direction'] });
    server.put('方#かた', { reading: 'かた', keys: ['person'] });
    await sync.syncAll();
    expect(items()['方#ほう'].keys).toEqual(['direction', 'way']);
    expect(server.items['方#ほう'].keys).toEqual(['direction', 'way']);
    expect(Object.hasOwn(items(), '方')).toBe(false);
});

test('automatic syncs are throttled; queued events start one early', async () => {
    expect(await sync.autoSync()).toMatchObject({ state: 'ok' });
    const status = storage.syncStatus;
    expect(await sync.autoSync()).toEqual({ state: 'skipped' });
    storage.syncLastAttempt = 0;
    sync.onRecorded('ja', sync.EARLY_SYNC_EVENTS - 1);
    await tick();
    expect(storage.syncLastAttempt).toBe(0);
    sync.onRecorded('ja', sync.EARLY_SYNC_EVENTS);
    await tick(); await tick();
    expect(storage.syncLastAttempt).toBeGreaterThan(0);
    // Lets the sync that started finish, so it doesn't run on into the next test.
    while (storage.syncStatus === status) await tick();
});

describe('auth', () => {
    test('an expired token is refreshed once for concurrent syncs, and saved before use', async () => {
        server.token = 'A-new';
        server.refreshToken = 'R1';
        storage.ja = undefined;
        delete storage.ja;
        storage.es = { words: { cat: { native: 'gato' } }, settings: {} };
        await store().recordEvents('es', [{ item: 'gato', event: 'good', ts: '2026-12-19T12:00:00+01:00' }]);
        server.token = 'stale-on-purpose';
        await Promise.all([sync.syncLang('ja'), sync.syncLang('es')]);
        expect(server.refreshes).toBe(1);
        expect(await auth()).toMatchObject({ access_token: 'A2', refresh_token: 'R2' });
        expect(storage).not.toHaveProperty('syncAuth');
        expect(storage.syncAccount).toBe(SERVER);
    });

    test('a dead refresh token logs out and asks for a login', async () => {
        server.token = 'other';
        server.refreshToken = 'rotated-elsewhere';
        expect(await sync.syncAll()).toMatchObject({ state: 'login' });
        expect(await auth()).toBeUndefined();
        expect(storage).not.toHaveProperty('syncAccount');
        expect(storage.syncStatus).toMatchObject({ state: 'login' });
    });

    test('being offline keeps the login and the outbox', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await store().recordEvents('ja', [{ item: '猫', event: 'good', ts: '2026-12-19T12:00:00+09:00' }]);
        server.offline = true;
        expect(await sync.syncAll()).toMatchObject({ state: 'error' });
        expect(await auth()).toBeDefined();
        expect(queued()).toHaveLength(1);
        console.error.mockRestore();
    });

    test('the token only goes to the server that issued it; another server needs its own login', async () => {
        storage.syncSettings.server = 'https://other.example';
        expect(await sync.syncAll()).toMatchObject({ state: 'login', message: expect.stringMatching(/other\.example/) });
        expect(fetch).not.toHaveBeenCalled();
        expect(await auth()).toBeUndefined();
    });

    test('no plain http off this machine, for sync or login', async () => {
        const plain = 'http://pi.example';
        storage.syncSettings.server = plain;
        storage.syncAuth.baseUrl = plain;
        expect(await sync.syncAll()).toMatchObject({ state: 'login', message: expect.stringMatching(/https/) });
        expect(fetch).not.toHaveBeenCalled();
        await expect(sync.login(plain)).rejects.toThrow(/https/);
    });

    test('sync requests never follow redirects', async () => {
        await sync.syncAll();
        expect(fetch.mock.calls.every(([, init]) => init.redirect === 'error')).toBe(true);
    });

    test('a login from before the account marker shows as logged in after an update', async () => {
        storage.syncSettings.enabled = false;
        await sync.restoreAccount();
        expect(storage.syncAccount).toBe(SERVER);
    });

    test('a changed server or deck starts again from cursor 0', async () => {
        await sync.syncAll();
        storage.syncSettings.decks = { ja: 'japanese-2' };
        await sync.syncAll();
        expect(server.bodies.at(-2)).toMatchObject({ deck: 'japanese-2', cursor: 0, events: [] });
    });
});

test('on Firefox, nothing syncs until sharing learning activity is granted', async () => {
    browser.runtime = { getBrowserInfo: jest.fn() };
    browser.permissions = { getAll: jest.fn(async () => ({ origins: [], permissions: [], data_collection: [] })) };
    expect(await sync.syncAll()).toMatchObject({ state: 'login', message: expect.stringMatching(/learning activity/) });
    expect(server.bodies).toHaveLength(0);
    browser.permissions.getAll.mockResolvedValue({ origins: [], permissions: [], data_collection: ['websiteActivity'] });
    expect(await sync.syncAll()).toMatchObject({ state: 'ok' });
});
