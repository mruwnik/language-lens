// Optional sync with a raspberry learn deck (local-mcp POST /learn/sync). When connected the
// server is authoritative: the extension sends its queued events and adopts the states it
// gets back, refolding events not yet sent on top. Standalone it schedules on its own.
import { connect, refresh, needsLogin } from '../lib/oauth.js';
import { hasSyncDataConsent } from '../lib/dataConsent.js';
import { isoLocal } from '../lib/fsrs.js';
import { readLang, applySync, uuid, isRefused } from './vocabStore.js';
import { defaultDictionaries } from '../lib/defaultDictionaries.js';
import { isSecureUrl, sameOrigin } from '../lib/urls.js';
import { getSecret, setSecret, removeSecret } from '../lib/secrets.js';

export const SETTINGS_KEY = 'syncSettings';
export const AUTH_KEY = 'syncAuth';
// The origin logged in to, for the popup: the login itself is secret.
export const ACCOUNT_KEY = 'syncAccount';
export const STATUS_KEY = 'syncStatus';
const DEVICE_KEY = 'syncDevice';
export const ALARM = 'lens-sync';
export const PERIOD_MINUTES = 15;
// Sync early once this many entries are waiting.
export const EARLY_SYNC_EVENTS = 50;
const BATCH = 500;
const MAX_ROUNDS = 20;

class LoginRequired extends Error {}

/** {enabled, server, decks: {lang: deck}}; a language's deck defaults to its code. */
export const loadSettings = async () => {
    const { [SETTINGS_KEY]: s = {} } = await browser.storage.local.get([SETTINGS_KEY]);
    return { enabled: false, server: '', decks: {}, ...s };
};

export const deckFor = (settings, lang) => settings.decks?.[lang] || lang;

const setStatus = status => browser.storage.local.set({ [STATUS_KEY]: { ...status, at: new Date().toISOString() } });

const device = async () => {
    const { [DEVICE_KEY]: id } = await browser.storage.local.get([DEVICE_KEY]);
    if (id) return id;
    const fresh = uuid();
    await browser.storage.local.set({ [DEVICE_KEY]: fresh });
    return fresh;
};

// ---- auth ----

const loadAuth = async () => (await getSecret(AUTH_KEY)) ?? null;

const saveAuth = async auth => {
    await setSecret(AUTH_KEY, auth);
    await browser.storage.local.set({ [ACCOUNT_KEY]: new URL(auth.baseUrl).origin });
};

/** Logins from before syncAccount existed have none for the popup to show. */
export const restoreAccount = async () => {
    const auth = await loadAuth();
    const { [ACCOUNT_KEY]: account } = await browser.storage.local.get([ACCOUNT_KEY]);
    if (auth && !account) await browser.storage.local.set({ [ACCOUNT_KEY]: new URL(auth.baseUrl).origin });
};

const dropAuth = async () => {
    await removeSecret(AUTH_KEY);
    await browser.storage.local.remove(ACCOUNT_KEY);
};

let refreshing = null;
/** One refresh at a time: a rotated refresh token can only be used once. */
const refreshAuth = stale => {
    refreshing ??= (async () => {
        const current = await loadAuth();
        // Someone else already refreshed while this request was in flight.
        if (current && current.access_token !== stale.access_token) return current;
        if (!current) throw new LoginRequired('Logged out');
        try {
            const fresh = await refresh(current);
            await saveAuth(fresh);
            return fresh;
        } catch (err) {
            if (!needsLogin(err)) throw err;
            await dropAuth();
            throw new LoginRequired('Log in again');
        }
    })().finally(() => {
        refreshing = null;
    });
    return refreshing;
};

const NEEDS_HTTPS = 'The sync server needs https (plain http only on this machine)';

// The token is the issuer's: another server, even one the user switched to, gets none.
const post = async (url, body) => {
    let auth = await loadAuth();
    if (!auth) throw new LoginRequired('Not logged in');
    if (!sameOrigin(url, auth.baseUrl)) {
        await dropAuth();
        throw new LoginRequired(`Log in to ${new URL(url).origin}`);
    }
    if (!isSecureUrl(url)) throw new LoginRequired(NEEDS_HTTPS);
    for (let attempt = 0; ; attempt++) {
        const resp = await fetch(url, {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.access_token}` },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30000),
        });
        if (resp.status === 401 && attempt === 0) {
            auth = await refreshAuth(auth);
            continue;
        }
        if (resp.status === 401) throw new LoginRequired('Log in again');
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(`${url} → HTTP ${resp.status}${json.error ? ` (${json.error})` : ''}`);
        return json;
    }
};

/** Runs the OAuth flow (from the background, since the popup closes when the login window opens). */
export const login = async server => {
    const baseUrl = server.trim().replace(/\/+$/, '');
    if (!isSecureUrl(baseUrl)) throw new Error(NEEDS_HTTPS);
    const auth = await connect(baseUrl, {
        extRedirect: browser.identity.getRedirectURL(),
        launch: url => browser.identity.launchWebAuthFlow({ url, interactive: true }),
    });
    await saveAuth(auth);
    return auth;
};

export const logout = dropAuth;

// ---- sync ----

/**
 * Field entries creating items the server doesn't have yet. Automatic first, so a reading
 * conflict with an item created meanwhile is caught; words the user chose that come back
 * over the daily budget are sent again as explicit edits (see vocabStore's handleRejection).
 */
const creations = (data, outbox) => {
    const queued = new Set(outbox.map(e => e.item));
    return Object.entries(data.items)
        .filter(([id, item]) => !item.synced && !isRefused(item) && (item.keys.length || queued.has(id)))
        .map(([id, item]) => ({
            id: uuid(),
            ts: isoLocal(),
            item: id,
            ...(item.reading ? { reading: item.reading } : {}),
            gloss: item.gloss,
            keys: item.keys,
            kind: item.kind ?? 'word',
            source: item.createAsEdit ? 'lens-edit' : 'lens',
        }));
};

const byTime = outbox => outbox
    .map((e, i) => [e, i])
    .sort(([a, i], [b, j]) => Date.parse(a.ts) - Date.parse(b.ts) || i - j)
    .map(([e]) => e);

const round = async (lang, { server, deck, reset }, { pullOnly = false } = {}) => {
    const { data, outbox } = await readLang(lang);
    const cursor = reset ? 0 : data?.sync?.cursor ?? 0;
    // Events of an item the server refused to create would create it bare; they wait with it.
    const waiting = new Set(Object.keys(data?.items ?? {}).filter(id => isRefused(data.items[id])));
    const pending = pullOnly || !data ? [] : byTime(outbox.filter(e => !waiting.has(e.item))).slice(0, BATCH);
    const created = pullOnly || !data ? [] : creations(data, outbox);
    const events = [...created, ...pending];
    const response = await post(`${server}/learn/sync`, { deck, device: await device(), cursor, events });
    const result = await applySync(lang, {
        sent: pending.map(e => e.id),
        created: created.map(e => e.id),
        response,
        reset,
        sync: { server, deck, cursor: response.cursor, config: response.config },
    });
    return { ...result, sent: pending.length, response };
};

const inFlight = new Map();

/** Syncs one language's deck; resolves to a status. */
export const syncLang = lang => {
    if (inFlight.has(lang)) return inFlight.get(lang);
    const run = (async () => {
        const settings = await loadSettings();
        if (!settings.enabled || !settings.server) return { state: 'off' };
        const server = settings.server.replace(/\/+$/, '');
        const deck = deckFor(settings, lang);
        const { data } = await readLang(lang);
        const reset = data?.sync?.server !== server || data?.sync?.deck !== deck;
        let last;
        // First learn what the server has, so local items join existing ones instead of colliding.
        if (reset || Object.values(data?.items ?? {}).some(item => !item.synced)) {
            last = await round(lang, { server, deck, reset }, { pullOnly: true });
        }
        for (let i = 0; i < MAX_ROUNDS; i++) {
            const waiting = last?.outbox.length ?? Infinity;
            last = await round(lang, { server, deck, reset: false });
            // Entries held back (budget) stay queued; stop once a full batch drains nothing.
            const drained = last.sent === BATCH && last.outbox.length < waiting;
            if (!last.retry && !drained) break;
        }
        return { state: 'ok', deck, config: last.response.config };
    })().finally(() => inFlight.delete(lang));
    inFlight.set(lang, run);
    return run;
};

const knownLangs = async settings => {
    const { lastLanguage } = await browser.storage.local.get(['lastLanguage']);
    return [...new Set([lastLanguage ?? 'ja', ...Object.keys(settings.decks ?? {}), ...Object.keys(defaultDictionaries)])];
};

/** Syncs the current language and every language with events waiting. */
export const syncAll = async () => {
    const settings = await loadSettings();
    if (!settings.enabled || !settings.server) return { state: 'off' };
    if (!(await hasSyncDataConsent())) {
        const status = { state: 'login', message: 'Log in again to allow sharing your learning activity' };
        await setStatus(status);
        return status;
    }
    const { lastLanguage } = await browser.storage.local.get(['lastLanguage']);
    const langs = [];
    for (const lang of await knownLangs(settings)) {
        const { data, outbox } = await readLang(lang);
        if (lang === (lastLanguage ?? 'ja') || (data && outbox.length)) langs.push(lang);
    }
    try {
        const results = {};
        for (const lang of langs) results[lang] = await syncLang(lang);
        const status = { state: 'ok', message: `Synced ${langs.join(', ')}`, results };
        await setStatus(status);
        return status;
    } catch (err) {
        const status = err instanceof LoginRequired
            ? { state: 'login', message: err.message }
            : { state: 'error', message: err.message };
        if (!(err instanceof LoginRequired)) console.error('Sync failed:', err);
        await setStatus(status);
        return status;
    }
};

const LAST_ATTEMPT_KEY = 'syncLastAttempt';
// Chrome restarts an idle service worker often, so wakes alone mustn't each cost a request.
export const MIN_AUTO_GAP_MS = 5 * 60000;

/** Syncs unless an automatic sync was tried recently. */
export const autoSync = async () => {
    const { [LAST_ATTEMPT_KEY]: last = 0 } = await browser.storage.local.get([LAST_ATTEMPT_KEY]);
    if (Date.now() - last < MIN_AUTO_GAP_MS) return { state: 'skipped' };
    await browser.storage.local.set({ [LAST_ATTEMPT_KEY]: Date.now() });
    return syncAll();
};

/** Called on every background start: keeps the periodic alarm registered. */
export const ensureAlarm = async () => {
    if (!(await browser.alarms?.get(ALARM))) browser.alarms?.create(ALARM, { periodInMinutes: PERIOD_MINUTES });
};

export const onAlarm = alarm => {
    if (alarm?.name === ALARM) syncAll();
};

export const onRecorded = (lang, queued) => {
    if (queued >= EARLY_SYNC_EVENTS) autoSync();
};

/** Returns undefined for messages that are not about sync. */
export const handleSyncMessage = message => {
    switch (message?.type) {
        case 'SYNC_LOGIN':
            return login(message.server)
                .then(() => syncAll())
                .catch(err => ({ state: 'error', message: `Login failed: ${err.message}` }));
        case 'SYNC_LOGOUT':
            return logout().then(() => setStatus({ state: 'login', message: 'Logged out' })).then(() => ({}));
        case 'SYNC_NOW':
            return syncAll();
        default:
            return undefined;
    }
};
