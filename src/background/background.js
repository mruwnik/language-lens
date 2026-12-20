import '../lib/browser.js';
import { loadLlmSettings, repairSavedModels, migrateSiteSettings } from '../lib/settings.js';
import { handleSiteMessage } from './sites.js';
import { spendingLimits } from '../lib/tokenCounter.js';
import { loadCache } from '../lib/translationCache.js';
import { handleRewrite, handleRequestNewWords, llmConfigured } from './rewriter.js';
import { handleVocabMessage, onEventsRecorded } from './vocabStore.js';
import { handleSyncMessage, onAlarm, onRecorded, autoSync, ensureAlarm, restoreAccount } from './sync.js';
import { restoreBadge } from './llmStatus.js';

const ICONS = {
  normal: {
    "16": "icons/icon16.png",
    "32": "icons/icon32.png",
    "48": "icons/icon48.png",
    "128": "icons/icon128.png"
  },
  warning: {
    "16": "icons/icon16-warning.png",
    "32": "icons/icon32-warning.png",
    "48": "icons/icon48-warning.png",
    "128": "icons/icon128-warning.png"
  },
  danger: {
    "16": "icons/icon16-danger.png",
    "32": "icons/icon32-danger.png",
    "48": "icons/icon48-danger.png",
    "128": "icons/icon128-danger.png"
  }
};


// Update extension icon based on API key and spending limits
async function updateExtensionIcon() {
  const settings = await loadLlmSettings();
  if (!llmConfigured(settings)) {
    await browser.action.setIcon({ path: ICONS.warning });
    await browser.action.setTitle({ title: 'Language Lens - no LLM configured, using simple word replacement' });
    return;
  }

  let iconState = 'normal';
  let title = 'Language Lens';
  const severity = { normal: 0, warning: 1, danger: 2 };
  for (const { name, unit, used, limit } of await spendingLimits(settings)) {
    const percentage = Math.round((used / limit) * 100);
    const cap = unit === 'usd' ? 'spending cap' : 'token limit';
    const [state, text] = percentage >= 100 ? ['danger', `${name} ${cap} exceeded`]
      : percentage >= 80 ? ['warning', `Approaching ${name.toLowerCase()} ${cap}`]
      : ['normal', ''];
    if (severity[state] > severity[iconState]) {
      iconState = state;
      title = `${text} (${percentage}%)`;
    }
  }
  await browser.action.setIcon({ path: ICONS[iconState] });
  await browser.action.setTitle({ title });
}

const handleMessage = async (request, sender) => {
    switch (request?.type) {
        case 'REQUEST_NEW_WORDS': {
            const result = await handleRequestNewWords(request.payload ?? {});
            await updateExtensionIcon();
            return result;
        }
        case 'SETTINGS_UPDATED':
            await repairSavedModels();
            await updateExtensionIcon();
            return {};
        default: {
            const result = handleVocabMessage(request) ?? handleSyncMessage(request) ?? handleSiteMessage(request, sender);
            if (result) return result;
            console.warn(`Unknown message type: ${request?.type}`);
            return {};
        }
    }
};

// Pages' content scripts are less trusted than extension pages (a compromised renderer can
// send anything), so they may only record what they showed.
// SITE_DECISION takes its host from the sender, never the message (sites.js).
const PAGE_MESSAGES = new Set(['RECORD_SHOWN', 'RECORD_EVENTS', 'LEARN_READING', 'REVIEW_SLOT', 'MARK_BAD_REWRITE', 'SITE_DECISION']);
const MAX_PAGE_MESSAGE_CHARS = 1_000_000;
const LANG = /^[a-z]{2,3}(-[A-Z]{2})?$/;
const LANG_MESSAGES = new Set(['RECORD_SHOWN', 'RECORD_EVENTS', 'LEARN_READING', 'MARK_BAD_REWRITE', 'UPDATE_VOCAB']);

// By URL, not `sender.tab`: Firefox for Android opens the popup in a tab.
const fromExtensionPage = sender => sender?.id === browser.runtime.id
    && Boolean(sender.url?.startsWith(browser.runtime.getURL('')));

/** Why the request is refused, or null. `lang` becomes a storage key, so it must be a code. */
const refusal = (request, sender) => {
    const page = !fromExtensionPage(sender);
    if (page && !PAGE_MESSAGES.has(request?.type)) return `${request?.type} is not allowed from pages`;
    if (page && JSON.stringify(request).length > MAX_PAGE_MESSAGE_CHARS) return 'Message too large';
    if (LANG_MESSAGES.has(request?.type) && !LANG.test(request.lang)) return 'Not a language code';
    return null;
};

// One-shot requests. sendResponse + `return true` works in both Firefox and Chrome.
browser.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const refused = refusal(request, sender);
    if (refused) sendResponse({ error: refused });
    else handleMessage(request, sender).then(sendResponse, err => sendResponse({ error: err.message }));
    return true;
});

const validRewrite = request => request.type === 'REWRITE' && LANG.test(request.payload?.lang)
    && Array.isArray(request.payload.sentences) && JSON.stringify(request).length <= MAX_PAGE_MESSAGE_CHARS;

// Streaming rewrites (content script). The tab sends CANCEL {ids} for text it no longer shows;
// a disconnect cancels everything it asked for.
browser.runtime.onConnect.addListener(port => {
    let open = true;
    const cancels = [];
    // A request registers for cancels only once it has started, which can be after one arrives.
    const cancelledIds = [];
    port.onDisconnect.addListener(() => {
        open = false;
        cancels.forEach(cancel => cancel());
    });
    const channel = {
        send: msg => {
            if (!open) return false;
            try {
                port.postMessage(msg);
            } catch {
                open = false;
            }
            return open;
        },
        onCancel: fn => {
            cancels.push(fn);
            if (!open) fn();
            else if (cancelledIds.length) fn(cancelledIds);
        },
    };
    port.onMessage.addListener(request => {
        if (request?.type === 'CANCEL') {
            if (!Array.isArray(request.ids)) return;
            cancelledIds.push(...request.ids);
            cancels.forEach(cancel => cancel(request.ids));
            return;
        }
        if (request?.type !== 'REWRITE') return;
        if (!validRewrite(request)) {
            channel.send({ type: 'TRANSLATION_COMPLETE' });
            return;
        }
        handleRewrite(request.payload, channel)
            .catch(err => {
                console.error('Rewrite failed:', err);
                channel.send({ type: 'TRANSLATION_COMPLETE' });
            })
            .finally(() => updateExtensionIcon().catch(() => {}));
    });
});

// Registered synchronously, so an alarm that wakes the background is delivered.
browser.alarms?.onAlarm.addListener(onAlarm);
browser.runtime.onStartup?.addListener(() => autoSync());
browser.runtime.onInstalled?.addListener(() => autoSync());
onEventsRecorded(onRecorded);
ensureAlarm().catch(err => console.error('Could not schedule sync:', err));
restoreAccount().catch(err => console.error('Could not read the sync login:', err));

// Old installs can have a retired model saved, which would fail every request.
Promise.all([loadCache(), repairSavedModels(), restoreBadge(), migrateSiteSettings()])
    .then(updateExtensionIcon)
    .catch(err => console.error('Background initialisation failed:', err));
