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

export const DEFAULT_COST_LIMITS = { daily: 1, monthly: 10 };

// USD per million tokens, from Anthropic's model docs. Models missing here show tokens only;
// OpenAI and Google prices are left out until checked against their price pages.
// Haiku 5.5 costs 5x more on prompts over 100K tokens, which this extension never sends.
export const MODEL_PRICES = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-fable-5-2': { input: 8, output: 40 },
};

// Pages whose text must not go to an LLM unless the user whitelists them. Patterns as in
// matchesUrlPattern: a bare host covers its subdomains, * matches anything.
export const SENSITIVE_DOMAINS = [
  // Mail
  'mail.google.com', 'outlook.live.com', 'outlook.office.com', 'mail.proton.me', 'fastmail.com',
  // Banking and payments
  '*bank*', 'paypal.com', 'chase.com', 'wellsfargo.com', 'hsbc.com', 'barclays.co.uk', 'revolut.com', 'wise.com',
  // Password managers
  'bitwarden.com', '1password.com',
  // Medical portals
  '*mychart*',
  // Sign-in and local pages
  'accounts.google.com', 'login.*', 'auth.*', 'localhost', '127.0.0.1',
];
