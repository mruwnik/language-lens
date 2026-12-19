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
// Tokens, for models with no known price (OpenAI, Google): about the cost caps at cheap-model prices.
export const DEFAULT_UNPRICED_TOKEN_LIMITS = { daily: 2_000_000, monthly: 20_000_000 };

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

// Pages whose text must not go to an LLM unless the user lists their exact host. Patterns as
// in matchesUrlPattern: a bare host covers its subdomains, a path is matched from the host on,
// * matches anything. Private addresses (localhost, 10.*, 192.168.*, *.local) are always included.
export const SENSITIVE_DOMAINS = [
  // Mail
  'mail.google.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'mail.proton.me', 'fastmail.com',
  'mail.yahoo.com', 'icloud.com', 'mail.aol.com', 'gmx.net', 'gmx.com', 'web.de', 'tuta.com', 'zoho.com',
  // Chat
  'app.slack.com', 'web.whatsapp.com', 'discord.com', 'messenger.com', 'web.telegram.org', 'teams.microsoft.com',
  'teams.live.com', 'chat.google.com', 'signal.org', 'app.element.io',
  // Documents and accounts
  'docs.google.com', 'drive.google.com', 'myaccount.google.com', 'accounts.google.com', 'onedrive.live.com', 'dropbox.com',
  // Banking, payments and investing
  '*bank*', 'paypal.com', 'chase.com', 'wellsfargo.com', 'citi.com', 'americanexpress.com', 'capitalone.com', 'usbank.com',
  'schwab.com', 'fidelity.com', 'vanguard.com', 'etrade.com', 'robinhood.com', 'hsbc.com', 'barclays.co.uk', 'lloydsbank.com',
  'natwest.com', 'revolut.com', 'wise.com', 'monzo.com', 'n26.com', 'ing.de', 'ing.com', 'sparkasse.de', 'comdirect.de',
  'venmo.com', 'stripe.com', 'klarna.com', 'coinbase.com', 'kraken.com',
  // Password managers
  'bitwarden.com', '1password.com', 'lastpass.com', 'dashlane.com', 'keepersecurity.com', 'proton.me/pass',
  // Cloud consoles and API keys
  'console.aws.amazon.com', 'signin.aws.amazon.com', 'console.cloud.google.com', 'portal.azure.com', 'dash.cloudflare.com',
  'platform.openai.com', 'console.anthropic.com', 'github.com/settings', 'gitlab.com/-/profile', 'app.netlify.com', 'vercel.com/account',
  // Government tax and health, medical portals
  'irs.gov', 'ssa.gov', 'healthcare.gov', 'login.gov', 'tax.service.gov.uk', 'elster.de', 'zocdoc.com', '*mychart*',
  // Sign-in
  'login.*', 'auth.*', 'sso.*', 'signin.*', 'id.*', 'account.*', 'accounts.*', 'login.microsoftonline.com', 'okta.com',
  '/login', '/signin', '/sign-in', '/account', '/checkout', '/password',
];
