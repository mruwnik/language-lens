import { createHash, webcrypto } from 'node:crypto';
import { connect, refresh, redirectUri, needsLogin, OAuthError } from '../src/lib/oauth.js';

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

const META = {
    authorization_endpoint: 'https://h/authorize',
    token_endpoint: 'https://h/token',
    registration_endpoint: 'https://h/register',
};
const FIREFOX = 'https://abc123.extensions.allizom.org/';
const LOOPBACK = 'http://127.0.0.1/mozoauth2/abc123';
const CHROME = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/';

const ok = body => ({ ok: true, status: 200, json: async () => body });

const fakeServer = ({ token = { access_token: 'A', refresh_token: 'R' }, tokenStatus = 200 } = {}) => {
    const calls = [];
    global.fetch = async (url, init = {}) => {
        calls.push({ url, init });
        if (url === 'https://h/.well-known/oauth-authorization-server') return ok(META);
        if (url === META.registration_endpoint) return ok({ client_id: 'cid' });
        if (url === META.token_endpoint) return { ok: tokenStatus < 400, status: tokenStatus, json: async () => token };
        throw new Error(`unexpected ${url}`);
    };
    return calls;
};
const form = call => Object.fromEntries(new URLSearchParams(call.init.body));

test('Chrome keeps its chromiumapp.org redirect; Firefox uses the loopback form', () => {
    expect(redirectUri(CHROME)).toBe(CHROME);
    expect(redirectUri(FIREFOX)).toBe(LOOPBACK);
});

test('connect registers a public client, authorizes with PKCE and exchanges the code', async () => {
    const calls = fakeServer();
    let authUrl;
    const launch = async url => {
        authUrl = new URL(url);
        return `${CHROME}?code=C&state=${authUrl.searchParams.get('state')}`;
    };
    const auth = await connect('https://h', { extRedirect: CHROME, launch });

    const registration = JSON.parse(calls.find(c => c.url === META.registration_endpoint).init.body);
    expect(registration).toMatchObject({ redirect_uris: [CHROME], token_endpoint_auth_method: 'none' });
    const p = authUrl.searchParams;
    expect(p.get('redirect_uri')).toBe(CHROME);
    expect(p.get('code_challenge_method')).toBe('S256');
    // local-mcp forgets a registered client's scope, so any requested scope is refused
    expect(p.has('scope')).toBe(false);
    expect(registration).not.toHaveProperty('scope');
    const exchange = form(calls.find(c => c.url === META.token_endpoint));
    expect(exchange).toMatchObject({ grant_type: 'authorization_code', code: 'C', redirect_uri: CHROME, client_id: 'cid' });
    expect(p.get('code_challenge')).toBe(createHash('sha256').update(exchange.code_verifier).digest('base64url'));
    expect(auth).toEqual({ baseUrl: 'https://h', token_endpoint: META.token_endpoint, client_id: 'cid', access_token: 'A', refresh_token: 'R' });
});

test.each([
    ['a state mismatch', `${LOOPBACK}?code=C&state=forged`],
    ['an error redirect', `${LOOPBACK}?error=access_denied`],
])('connect rejects %s without exchanging a code', async (_, redirect) => {
    const calls = fakeServer();
    await expect(connect('https://h', { extRedirect: FIREFOX, launch: async () => redirect })).rejects.toThrow(OAuthError);
    expect(calls.some(c => c.url === META.token_endpoint)).toBe(false);
});

const AUTH = { baseUrl: 'https://h', token_endpoint: META.token_endpoint, client_id: 'cid', access_token: 'A', refresh_token: 'R' };

test('refresh trades the refresh token, keeping it when not rotated', async () => {
    const calls = fakeServer({ token: { access_token: 'A2', refresh_token: 'R2' } });
    expect(await refresh(AUTH)).toEqual({ ...AUTH, access_token: 'A2', refresh_token: 'R2' });
    expect(form(calls[0])).toEqual({ grant_type: 'refresh_token', refresh_token: 'R', client_id: 'cid' });
    fakeServer({ token: { access_token: 'A3' } });
    expect((await refresh(AUTH)).refresh_token).toBe('R');
});

test('a dead refresh token needs a login, at any status; a network failure does not', async () => {
    fakeServer({ tokenStatus: 401, token: { error: 'invalid_grant' } });
    const dead = await refresh(AUTH).catch(e => e);
    expect(dead).toMatchObject({ status: 401, error: 'invalid_grant' });
    expect(needsLogin(dead)).toBe(true);
    global.fetch = async () => { throw new TypeError('Failed to fetch'); };
    const offline = await refresh(AUTH).catch(e => e);
    expect(offline).toBeInstanceOf(OAuthError);
    expect(needsLogin(offline)).toBe(false);
    expect(needsLogin(new OAuthError('x', { status: 500, error: 'server_error' }))).toBe(false);
});
