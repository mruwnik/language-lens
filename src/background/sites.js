import { loadSiteSettings, normalHost, setSiteEnabled, siteDecision } from '../lib/settings.js';

const ANSWERS = new Set(['yes', 'no', 'ignored']);

// The page's answer to "Language Lens on this site?". The host is the sender's, never the
// message's, and only a site still to be asked about can be answered, so a page can neither
// name another site nor open a sensitive one.
const decideSite = async (decision, sender) => {
    if (!sender?.tab || sender.frameId !== 0 || !ANSWERS.has(decision)) return { error: 'not a question this page was asked' };
    const settings = await loadSiteSettings();
    if (siteDecision(sender.url, settings) !== 'ask') return { error: 'not a question this page was asked' };
    const host = normalHost(new URL(sender.url).hostname);
    if (decision === 'yes') await browser.storage.local.set(setSiteEnabled(settings, host, true));
    else await browser.storage.local.set({ sitePrompts: { ...settings.sitePrompts, [host]: decision } });
    return { ok: true };
};

/** Handles SITE_DECISION {decision: 'yes' | 'no' | 'ignored'}; undefined for other messages. */
export const handleSiteMessage = (request, sender) =>
    request?.type === 'SITE_DECISION' ? decideSite(request.decision, sender) : undefined;
