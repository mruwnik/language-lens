// OAuth for the sync server: discovery, dynamic client registration, PKCE (S256) through an
// injected `launch` (identity.launchWebAuthFlow), code exchange and refresh.
// Ported from checker's extension/lib/oauth.js.

import { sameOrigin } from './urls.js';

const TIMEOUT_MS = 30000;

/** Carries the HTTP status and OAuth `error`, so callers can tell a revoked login from a network fault. */
export class OAuthError extends Error {
    constructor(message, { status = 0, error = '' } = {}) {
        super(message);
        this.name = 'OAuthError';
        this.status = status;
        this.error = error;
    }
}

const FOREIGN_ENDPOINT = 'foreign_endpoint';

/** The refresh token is dead (replayed, rotated or revoked): only logging in again helps. */
export const needsLogin = err => err instanceof OAuthError
    && (['invalid_grant', 'invalid_client', FOREIGN_ENDPOINT].includes(err.error) || err.status === 400 || err.status === 401);

// Codes and tokens go only to the server the user chose, whatever its metadata says.
const checkOrigin = (baseUrl, url) => {
    if (!sameOrigin(baseUrl, url)) throw new OAuthError(`${url} is not on ${baseUrl}`, { error: FOREIGN_ENDPOINT });
};

/**
 * Chrome only intercepts https://<id>.chromiumapp.org/, which is what getRedirectURL() gives
 * and the server allows. Firefox's allizom.org URL isn't allowed, but Firefox also intercepts
 * this loopback form, which servers accept by default.
 */
export const redirectUri = extRedirect => {
    const host = new URL(extRedirect).hostname;
    if (host.endsWith('.chromiumapp.org')) return extRedirect;
    return `http://127.0.0.1/mozoauth2/${host.split('.')[0]}`;
};

const base64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const randomString = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

const sha256 = async s => base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

const fetchJson = async (url, init) => {
    let resp;
    try {
        resp = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
        throw new OAuthError(`${url}: ${err.message}`);
    }
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
        throw new OAuthError(`${url} → HTTP ${resp.status}${body.error ? ` (${body.error})` : ''}`,
            { status: resp.status, error: body.error ?? '' });
    }
    return body;
};

const postForm = (url, fields) => fetchJson(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
});

const clientFields = auth => ({
    client_id: auth.client_id,
    ...(auth.client_secret ? { client_secret: auth.client_secret } : {}),
});

/** Runs the whole login; returns {baseUrl, token_endpoint, client_id, access_token, refresh_token}. */
export const connect = async (baseUrl, { extRedirect, launch }) => {
    const meta = await fetchJson(`${baseUrl}/.well-known/oauth-authorization-server`);
    ['authorization_endpoint', 'token_endpoint', 'registration_endpoint'].forEach(f => checkOrigin(baseUrl, meta[f]));
    const redirect = redirectUri(extRedirect);
    const client = await fetchJson(meta.registration_endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            client_name: 'Language Lens',
            redirect_uris: [redirect],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
        }),
    });

    const verifier = randomString();
    const state = randomString();
    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.search = new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: redirect,
        code_challenge: await sha256(verifier),
        code_challenge_method: 'S256',
        state,
    }).toString();

    const back = new URL(await launch(authUrl.toString())).searchParams;
    if (back.get('error')) throw new OAuthError(`authorization refused: ${back.get('error')}`, { error: back.get('error') });
    if (back.get('state') !== state) throw new OAuthError('authorization state mismatch');

    const auth = {
        baseUrl,
        token_endpoint: meta.token_endpoint,
        client_id: client.client_id,
        ...(client.client_secret ? { client_secret: client.client_secret } : {}),
    };
    const tokens = await postForm(meta.token_endpoint, {
        grant_type: 'authorization_code',
        code: back.get('code'),
        redirect_uri: redirect,
        code_verifier: verifier,
        ...clientFields(auth),
    });
    return { ...auth, access_token: tokens.access_token, refresh_token: tokens.refresh_token };
};

export const refresh = async auth => {
    checkOrigin(auth.baseUrl, auth.token_endpoint);
    const tokens = await postForm(auth.token_endpoint, {
        grant_type: 'refresh_token',
        refresh_token: auth.refresh_token,
        ...clientFields(auth),
    });
    return { ...auth, access_token: tokens.access_token, refresh_token: tokens.refresh_token || auth.refresh_token };
};
