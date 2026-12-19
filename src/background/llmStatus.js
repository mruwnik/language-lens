// The last LLM failure, kept until a rewrite succeeds, so a broken setup is visible
// (toolbar badge, popup) instead of silently falling back to simple replacement.
const KEY = 'llmStatus';

let failing; // unknown until first read

const showBadge = on => Promise.all([
    browser.action.setBadgeText({ text: on ? '!' : '' }),
    on && browser.action.setBadgeBackgroundColor({ color: '#c62828' }),
]);

export async function reportFailure(error) {
    failing = true;
    await browser.storage.local.set({ [KEY]: { error, at: Date.now() } });
    await showBadge(true);
}

export async function reportSuccess() {
    failing ??= Boolean((await browser.storage.local.get(KEY))[KEY]);
    if (!failing) return;
    failing = false;
    await browser.storage.local.remove(KEY);
    await showBadge(false);
}

/** The badge doesn't survive a browser restart; the stored failure does. */
export async function restoreBadge() {
    failing = Boolean((await browser.storage.local.get(KEY))[KEY]);
    await showBadge(failing);
}
