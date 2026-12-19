export const LLM_PROVIDERS = {
  OPENAI: 'openai',
  ANTHROPIC: 'anthropic',
  OPENWEBUI: 'openwebui',
  GOOGLE: 'google'
};

export const DEFAULT_PROVIDER = LLM_PROVIDERS.OPENAI;

export const DEFAULT_OPENWEBUI_URL = 'http://localhost:5000';

// Only Anthropic gets a fixed default; other providers' defaults are picked
// from their fetched model list, since their IDs churn too fast to hard-code.
export const DEFAULT_MODELS = {
  [LLM_PROVIDERS.ANTHROPIC]: 'claude-haiku-5-5'
};

// Shown when there's no key or the models endpoint can't be reached.
export const FALLBACK_MODELS = {
  [LLM_PROVIDERS.ANTHROPIC]: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']
};

// Unused; only keeps background.js/llmProviders.js building until the pipeline
// branch (which drops their imports in favour of settings.suggestionModel) lands.
export const BEST_MODELS = {};
