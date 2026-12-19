import {
  LLM_PROVIDERS,
  DEFAULT_PROVIDER,
  DEFAULT_MODELS,
  DEFAULT_OPENWEBUI_URL,
  FALLBACK_MODELS,
  DEFAULT_COST_LIMITS,
  SENSITIVE_DOMAINS
} from './constants.js';

const MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

export async function loadKey(provider) {
  const key = `${provider}ApiKey`;
  const data = await browser.storage.local.get([key]);
  return data[key];
}

export async function loadLlmSettings() {
  const data = await browser.storage.local.get([
    'llmProvider',
    'llmModel',
    'suggestionModel',
    'openaiApiKey',
    'anthropicApiKey',
    'googleApiKey',
    'openwebuiApiKey',
    'openwebuiBaseUrl',
    'dailyCostLimit',
    'monthlyCostLimit',
    'dailyUnpricedTokenLimit',
    'monthlyUnpricedTokenLimit',
    'domainMode',
    'domainList',
    'skipSensitiveDomains'
  ]);
  const llmProvider = data.llmProvider || DEFAULT_PROVIDER;
  const llmModel = data.llmModel || DEFAULT_MODELS[llmProvider];
  return {
    llmProvider,
    llmModel,
    suggestionModel: data.suggestionModel || llmModel,
    apiKey: data[`${llmProvider}ApiKey`],
    baseUrl: data.openwebuiBaseUrl || DEFAULT_OPENWEBUI_URL,
    // USD; 0 is no limit, unset is the default.
    dailyCostLimit: data.dailyCostLimit ?? DEFAULT_COST_LIMITS.daily,
    monthlyCostLimit: data.monthlyCostLimit ?? DEFAULT_COST_LIMITS.monthly,
    // Tokens, for models with no known price.
    dailyUnpricedTokenLimit: data.dailyUnpricedTokenLimit || 0,
    monthlyUnpricedTokenLimit: data.monthlyUnpricedTokenLimit || 0,
    domainMode: data.domainMode || 'blacklist',
    domainList: data.domainList || [],
    skipSensitiveDomains: data.skipSensitiveDomains ?? true
  };
}

/**
 * Save only the given settings. `apiKey` is stored for `llmProvider`.
 */
export async function saveLlmSettings({ apiKey, baseUrl, ...updates }) {
  if (apiKey !== undefined) {
    updates[`${updates.llmProvider}ApiKey`] = apiKey;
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

/**
 * `url` is host/path. A pattern without a path matches that host and its subdomains; one with a
 * path matches anywhere in the URL. `*` is the only wildcard.
 */
export function matchesUrlPattern(url, pattern) {
  // Patterns are often pasted from the address bar: `https://X.com/`.
  const bare = pattern.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
  const regex = bare
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*?');
  if (bare.includes('/')) return new RegExp(regex, 'i').test(url);
  return new RegExp(`^(.*\\.)?${regex}$`, 'i').test(url.split('/')[0]);
}

export async function shouldProcessDomain(url) {
  const { domainMode, domainList = [], skipSensitiveDomains } = await loadLlmSettings();
  const listed = domainList.some(pattern => matchesUrlPattern(url, pattern));
  const whitelisted = domainMode === 'whitelist' && listed;
  if (skipSensitiveDomains && !whitelisted && SENSITIVE_DOMAINS.some(pattern => matchesUrlPattern(url, pattern))) {
    return false;
  }
  if (domainList.length === 0) return true;
  return domainMode === 'whitelist' ? listed : !listed;
}
