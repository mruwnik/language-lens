// Firefox asks for consent to send synced learning events through the permissions API.
// Chrome has no such permission and rejects the key, so it is only used on Firefox.
const SYNC_DATA = ['websiteActivity'];

const asksDataConsent = () => typeof browser.runtime?.getBrowserInfo === 'function';

/** What to add to the Log in click's permissions.request. */
export const syncDataRequest = () => (asksDataConsent() ? { data_collection: SYNC_DATA } : {});

export const hasSyncDataConsent = async () => {
    if (!asksDataConsent()) return true;
    const { data_collection = [] } = await browser.permissions.getAll();
    return SYNC_DATA.every(p => data_collection.includes(p));
};
