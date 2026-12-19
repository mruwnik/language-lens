import '../lib/browser.js';
import { loadLlmSettings, repairSavedModels } from '../lib/settings.js';
import { getTokenUsage, getDateKey, getMonthStartKey } from '../lib/tokenCounter.js';
import { loadCache } from '../lib/translationCache.js';
import { handleRewrite, handleRequestNewWords, llmConfigured } from './rewriter.js';
import { handleVocabMessage, onEventsRecorded } from './vocabStore.js';
import { handleSyncMessage, onAlarm, onRecorded, autoSync, ensureAlarm } from './sync.js';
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


// Update extension icon based on API key and token limits
async function updateExtensionIcon() {
  const settings = await loadLlmSettings();
  if (!llmConfigured(settings)) {
    await browser.action.setIcon({ path: ICONS.warning });
    await browser.action.setTitle({ title: 'Language Lens - no LLM configured, using simple word replacement' });
    return;
  }

  // Check token limits if they're set
  if (settings.dailyTokenLimit || settings.monthlyTokenLimit) {
    const today = getDateKey();
    const monthStart = getMonthStartKey();
    const todayUsage = await getTokenUsage(settings.llmModel, today, today);
    const monthUsage = await getTokenUsage(settings.llmModel, monthStart, today);

    const todayTotal = todayUsage.input + todayUsage.output;
    const monthTotal = monthUsage.input + monthUsage.output;

    let iconState = 'normal';
    let title = 'Language Lens';

    // Check daily limit
    if (settings.dailyTokenLimit > 0) {
      const dailyPercentage = (todayTotal / settings.dailyTokenLimit) * 100;
      if (dailyPercentage >= 100) {
        iconState = 'danger';
        title = `Daily token limit exceeded (${Math.round(dailyPercentage)}%)`;
      } else if (dailyPercentage >= 80) {
        iconState = 'warning';
        title = `Approaching daily token limit (${Math.round(dailyPercentage)}%)`;
      }
    }

    // Check monthly limit - only update if more severe than daily
    if (settings.monthlyTokenLimit > 0) {
      const monthlyPercentage = (monthTotal / settings.monthlyTokenLimit) * 100;
      if (monthlyPercentage >= 100 && iconState !== 'danger') {
        iconState = 'danger';
        title = `Monthly token limit exceeded (${Math.round(monthlyPercentage)}%)`;
      } else if (monthlyPercentage >= 80 && iconState === 'normal') {
        iconState = 'warning';
        title = `Approaching monthly token limit (${Math.round(monthlyPercentage)}%)`;
      }
    }

    await browser.action.setIcon({ path: ICONS[iconState] });
    await browser.action.setTitle({ title });
  } else {
    await browser.action.setIcon({ path: ICONS.normal });
    await browser.action.setTitle({ title: 'Language Lens' });
  }
}

const handleMessage = async request => {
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
        case 'TOKEN_COUNT_UPDATED':
            await updateExtensionIcon();
            return {};
        default: {
            const result = handleVocabMessage(request) ?? handleSyncMessage(request);
            if (result) return result;
            console.warn(`Unknown message type: ${request?.type}`);
            return {};
        }
    }
};

// One-shot requests (popup). sendResponse + `return true` works in both Firefox and Chrome.
browser.runtime.onMessage.addListener((request, sender, sendResponse) => {
    handleMessage(request).then(sendResponse, err => sendResponse({ error: err.message }));
    return true;
});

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
            cancelledIds.push(...request.ids);
            cancels.forEach(cancel => cancel(request.ids));
            return;
        }
        if (request?.type !== 'REWRITE') return;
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

// Old installs can have a retired model saved, which would fail every request.
Promise.all([loadCache(), repairSavedModels(), restoreBadge()])
    .then(updateExtensionIcon)
    .catch(err => console.error('Background initialisation failed:', err));
