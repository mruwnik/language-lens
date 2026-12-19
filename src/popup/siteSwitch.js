// "On this site" in the popup: Language Lens on or off for the current tab's host.
import { loadSiteSettings, normalHost, setSiteEnabled, siteDecision } from '../lib/settings.js';

const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);

const why = (decision, url, sites) => {
    if (decision === 'ask') return 'Not decided yet: the page asks once.';
    if (decision === 'skip' && siteDecision(url, { ...sites, skipSensitiveDomains: false }) !== 'skip') {
        return 'Off: a sensitive site (mail, banking, sign-in…). Turn it on only if you are sure.';
    }
    return '';
};

/** Fills `container` with the switch for the active tab; hides it on pages that aren't websites. */
export async function initSiteSwitch(container) {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    let url;
    try {
        url = new URL(tab?.url ?? '');
    } catch {
        url = null;
    }
    if (!url || !/^https?:$/.test(url.protocol)) {
        container.hidden = true;
        return;
    }
    const host = normalHost(url.hostname);
    const box = el('input', { type: 'checkbox', id: 'siteEnabled' });
    const label = el('label', { htmlFor: 'siteEnabled' });
    label.append('On this site: ', el('strong', { textContent: host }));
    const note = el('span', { className: 'setting-help' });
    container.replaceChildren(el('div', { className: 'check-row' }), note);
    container.firstChild.append(box, label);

    const show = async () => {
        const sites = await loadSiteSettings();
        const decision = siteDecision(url.href, sites);
        box.checked = decision === 'process';
        note.textContent = why(decision, url.href, sites);
    };
    box.addEventListener('change', async () => {
        await browser.storage.local.set(setSiteEnabled(await loadSiteSettings(), host, box.checked));
        await show();
    });
    await show();
}
