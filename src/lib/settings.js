import {
  LLM_PROVIDERS,
  DEFAULT_PROVIDER,
  DEFAULT_MODELS,
  DEFAULT_OPENWEBUI_URL,
  FALLBACK_MODELS,
  DEFAULT_COST_LIMITS,
  DEFAULT_UNPRICED_TOKEN_LIMITS,
  SENSITIVE_DOMAINS
} from './constants.js';
import { getSecret, setSecret } from './secrets.js';
import { checkServerAccess } from './urls.js';

const MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

export const loadKey = provider => getSecret(`${provider}ApiKey`);

export async function loadLlmSettings() {
  const data = await browser.storage.local.get([
    'llmProvider',
    'llmModel',
    'suggestionModel',
    'openwebuiBaseUrl',
    'dailyCostLimit',
    'monthlyCostLimit',
    'dailyUnpricedTokenLimit',
    'monthlyUnpricedTokenLimit',
  ]);
  const llmProvider = data.llmProvider || DEFAULT_PROVIDER;
  const llmModel = data.llmModel || DEFAULT_MODELS[llmProvider];
  return {
    llmProvider,
    llmModel,
    suggestionModel: data.suggestionModel || llmModel,
    apiKey: await loadKey(llmProvider),
    baseUrl: data.openwebuiBaseUrl || DEFAULT_OPENWEBUI_URL,
    // USD; 0 is no limit, unset is the default.
    dailyCostLimit: data.dailyCostLimit ?? DEFAULT_COST_LIMITS.daily,
    monthlyCostLimit: data.monthlyCostLimit ?? DEFAULT_COST_LIMITS.monthly,
    // Tokens, for models with no known price; 0 is no limit here too.
    dailyUnpricedTokenLimit: data.dailyUnpricedTokenLimit ?? DEFAULT_UNPRICED_TOKEN_LIMITS.daily,
    monthlyUnpricedTokenLimit: data.monthlyUnpricedTokenLimit ?? DEFAULT_UNPRICED_TOKEN_LIMITS.monthly,
  };
}

// Text goes to an LLM only on sites the user allowed; others get asked once.
export const DEFAULT_ALLOWED_SITES = ['lesswrong.com'];
const SITE_FIELDS = ['domainMode', 'domainList', 'skipSensitiveDomains', 'sitePrompts'];

/** What decides where Language Lens runs: no keys, so it is safe to read in pages. */
export async function loadSiteSettings() {
  const data = await browser.storage.local.get(SITE_FIELDS);
  return {
    domainMode: data.domainMode || 'whitelist',
    domainList: data.domainList || DEFAULT_ALLOWED_SITES,
    skipSensitiveDomains: data.skipSensitiveDomains ?? true,
    // host -> 'no' (declined) | 'ignored' (the question went unanswered)
    sitePrompts: data.sitePrompts || {},
  };
}

/** The storage updates that turn Language Lens on or off for exactly this host. */
export function setSiteEnabled({ domainMode, domainList, sitePrompts }, host, on) {
  const others = domainList.filter(pattern => normalHost(pattern.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '')) !== host);
  if (domainMode === 'blacklist') return { domainList: on ? others : [...others, host] };
  const prompts = { ...sitePrompts };
  delete prompts[host];
  return on ? { domainList: [...others, host], sitePrompts: prompts } : { domainList: others, sitePrompts: { ...prompts, [host]: 'no' } };
}

const SITE_SETTINGS_VERSION = 1;

/**
 * Moves installs from before the allowlist onto it once. A blocklist's plain hosts are kept as
 * declined sites; its wildcard and path patterns have no equivalent and are dropped.
 */
export async function migrateSiteSettings() {
  const data = await browser.storage.local.get([...SITE_FIELDS, 'siteSettingsVersion']);
  if (data.siteSettingsVersion >= SITE_SETTINGS_VERSION) return;
  const list = data.domainList ?? [];
  const sitePrompts = { ...data.sitePrompts };
  let domainList = [...DEFAULT_ALLOWED_SITES];
  if (data.domainMode === 'whitelist') {
    domainList = [...new Set([...list, ...DEFAULT_ALLOWED_SITES])];
  } else {
    list.map(p => p.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '').toLowerCase())
      .filter(p => p && !/[*/]/.test(p))
      .forEach(host => { sitePrompts[normalHost(host)] = 'no'; });
  }
  await browser.storage.local.set({ domainMode: 'whitelist', domainList, sitePrompts, siteSettingsVersion: SITE_SETTINGS_VERSION });
}

/**
 * Save only the given settings. `apiKey` is stored for `llmProvider`.
 */
export async function saveLlmSettings({ apiKey, baseUrl, ...updates }) {
  if (apiKey !== undefined) {
    await setSecret(`${updates.llmProvider}ApiKey`, apiKey);
  }
  if (baseUrl !== undefined) {
    updates.openwebuiBaseUrl = baseUrl;
  }
  await browser.storage.local.set(updates);
}

async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`${response.status} from ${new URL(url).host}`);
  }
  return response.json();
}

const OPENAI_NON_CHAT = /(audio|realtime|transcribe|tts|image|search|instruct)|-\d{4}-\d{2}-\d{2}$/;

const fetchModels = {
  async [LLM_PROVIDERS.ANTHROPIC]({ apiKey }) {
    const headers = {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    };
    const models = [];
    let afterId;
    do {
      const url = new URL('https://api.anthropic.com/v1/models');
      url.searchParams.set('limit', '1000');
      if (afterId) url.searchParams.set('after_id', afterId);
      const page = await getJson(url, headers);
      models.push(...page.data.map(m => m.id));
      afterId = page.has_more ? page.last_id : null;
    } while (afterId);
    return models;
  },

  async [LLM_PROVIDERS.OPENAI]({ apiKey }) {
    const { data } = await getJson('https://api.openai.com/v1/models', { Authorization: `Bearer ${apiKey}` });
    return data
      .filter(m => /^(gpt-|chatgpt-|o\d)/.test(m.id) && !OPENAI_NON_CHAT.test(m.id))
      .sort((a, b) => b.created - a.created)
      .map(m => m.id);
  },

  async [LLM_PROVIDERS.GOOGLE]({ apiKey }) {
    const models = [];
    let pageToken;
    do {
      const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
      url.searchParams.set('pageSize', '1000');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const page = await getJson(url, { 'x-goog-api-key': apiKey });
      models.push(...(page.models || [])
        .filter(m => m.supportedGenerationMethods?.includes('generateContent'))
        .map(m => m.name.replace(/^models\//, '')));
      pageToken = page.nextPageToken;
    } while (pageToken);
    // Newest versions sort last by name.
    return models.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  },

  async [LLM_PROVIDERS.OPENWEBUI]({ apiKey, baseUrl }) {
    await checkServerAccess(baseUrl);
    const { data } = await getJson(`${baseUrl}/v1/models`, apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
    return data.map(m => m.id);
  }
};

const CHEAP_MODEL = {
  [LLM_PROVIDERS.ANTHROPIC]: m => /haiku/.test(m),
  [LLM_PROVIDERS.OPENAI]: m => /mini/.test(m),
  [LLM_PROVIDERS.GOOGLE]: m => /flash/.test(m) && !/(lite|image|tts|live|preview|exp)/.test(m)
};

/**
 * Word replacement runs on every page, so default to a cheap model.
 */
export function pickDefaultModel(provider, models) {
  if (models.includes(DEFAULT_MODELS[provider])) return DEFAULT_MODELS[provider];
  return models.find(m => CHEAP_MODEL[provider]?.(m)) ?? models[0];
}

/**
 * The saved models, unless the provider's live list no longer has them (a retired model
 * fails every request): then a default model and "same as main" for suggestions.
 */
export function chooseModels(provider, { models, live }, model, suggestion) {
  if (!model || (live && !models.includes(model))) model = pickDefaultModel(provider, models);
  if (live && suggestion && suggestion !== model && !models.includes(suggestion)) suggestion = '';
  return { model, suggestion };
}

/** Repairs saved models without waiting for the popup. Returns whether anything changed. */
export async function repairSavedModels() {
  const { llmModel = '', suggestionModel = '' } = await browser.storage.local.get(['llmModel', 'suggestionModel']);
  const { llmProvider, apiKey, baseUrl } = await loadLlmSettings();
  const list = await getAvailableModels(llmProvider, { apiKey, baseUrl });
  const { model = '', suggestion } = chooseModels(llmProvider, list, llmModel, suggestionModel);
  if (model === llmModel && suggestion === suggestionModel) return false;
  await saveLlmSettings({ llmModel: model, suggestionModel: suggestion });
  return true;
}

/**
 * Returns {models, live, error?}. `live` is false when the list is the static
 * fallback rather than what the provider actually serves.
 */
export async function getAvailableModels(provider, { apiKey, baseUrl = DEFAULT_OPENWEBUI_URL, force = false } = {}) {
  const fallback = { models: FALLBACK_MODELS[provider] || [], live: false };
  if (provider !== LLM_PROVIDERS.OPENWEBUI && !apiKey) return fallback;

  const endpoint = provider === LLM_PROVIDERS.OPENWEBUI ? baseUrl : undefined;
  const { modelCache = {} } = await browser.storage.local.get('modelCache');
  const cached = modelCache[provider]?.endpoint === endpoint ? modelCache[provider] : null;
  if (!force && cached && Date.now() - cached.fetchedAt < MODEL_CACHE_TTL_MS) {
    return { models: cached.models, live: true };
  }

  try {
    const models = await fetchModels[provider]({ apiKey, baseUrl });
    if (!models.length) throw new Error('no models returned');
    await browser.storage.local.set({
      modelCache: { ...modelCache, [provider]: { models, fetchedAt: Date.now(), endpoint } }
    });
    return { models, live: true };
  } catch (error) {
    console.error(`Failed to fetch ${provider} models:`, error);
    const result = cached ? { models: cached.models, live: true } : fallback;
    return { ...result, error: error.message };
  }
}

/** Lowercase, punycode, no trailing dot: how `location.hostname` gives it. Wildcards survive. */
export function normalHost(host) {
  const bare = host.trim().toLowerCase().replace(/\.+$/, '');
  try {
    return new URL(`http://${bare}`).hostname.replace(/\.+$/, '');
  } catch {
    return bare;
  }
}

const toRegex = s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*?');

/**
 * `url` is host/path. A pattern without a path matches that host and its subdomains; one with a
 * path matches from the host on, up to a path boundary; one that starts with `/` matches the
 * start of the path. `*` is the only wildcard.
 */
export function matchesUrlPattern(url, pattern) {
  // Patterns are often pasted from the address bar: `https://X.com/`.
  const bare = pattern.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
  const slash = bare.indexOf('/');
  const host = slash < 0 ? bare : bare.slice(0, slash);
  const path = slash < 0 ? '' : bare.slice(slash);
  const hostRegex = host ? `(?:[^/]*\\.)?${toRegex(normalHost(host))}` : '[^/]*';
  if (!path) return new RegExp(`^${hostRegex}$`, 'i').test(url.split('/')[0]);
  const end = path.endsWith('*') ? '' : '(?:[/?#]|$)';
  return new RegExp(`^${hostRegex}${toRegex(path)}${end}`, 'i').test(url);
}

const PRIVATE_IPV4 = /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.)/;
const PRIVATE_NAMES = /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)$/;
// Loopback, link-local and unique-local IPv6, with or without brackets.
const PRIVATE_IPV6 = /^\[?(?:::1|f[cd][0-9a-f]{2}:|fe80:)/i;
const isPrivateHost = host => PRIVATE_IPV4.test(host) || PRIVATE_NAMES.test(host) || PRIVATE_IPV6.test(host);

/**
 * Where Language Lens may send page text: 'process', 'skip', or (allowlist mode, a site never
 * decided) 'ask'. Sensitive sites are skipped even when a wildcard or parent domain on the
 * allowlist covers them; only the exact host, listed by the user, opens one.
 */
export function siteDecision(href, { domainMode, domainList = [], skipSensitiveDomains, sitePrompts = {} }) {
  let parsed;
  try {
    parsed = new URL(href);
  } catch {
    return 'skip';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'skip';
  const host = normalHost(parsed.hostname);
  if (!host) return 'skip';
  const url = `${host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  const listed = domainList.some(pattern => matchesUrlPattern(url, pattern));
  const allowlist = domainMode !== 'blacklist';
  const listedExactly = allowlist && domainList.some(pattern => normalHost(pattern.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '')) === host);
  if (skipSensitiveDomains && !listedExactly && (isPrivateHost(host) || SENSITIVE_DOMAINS.some(pattern => matchesUrlPattern(url, pattern)))) {
    return 'skip';
  }
  if (!allowlist) return listed ? 'skip' : 'process';
  if (listed) return 'process';
  return sitePrompts[host] ? 'skip' : 'ask';
}
