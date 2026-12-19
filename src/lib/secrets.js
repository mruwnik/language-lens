// API keys and the sync login live in the extension's own IndexedDB. Content scripts can read
// storage.local and get its onChanged events in every page's renderer; they can't reach this.
// (storage.local.setAccessLevel would do, but Firefox has it only for storage.session.)
export const SECRET_KEYS = ['openaiApiKey', 'anthropicApiKey', 'googleApiKey', 'openwebuiApiKey', 'syncAuth'];
const STORE = 'secrets';

const open = () => new Promise((resolve, reject) => {
    const req = indexedDB.open('language-lens', 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
});

// Firefox set to never remember history has no IndexedDB in extensions; storage.local still
// works there, so secrets stay there, as exposed as before, rather than not working at all.
let checked = null;
const usable = () => (checked ??= open().then(db => {
    db.close();
    return true;
}, err => {
    console.warn('No IndexedDB; keeping keys in storage.local:', err);
    return false;
}));

const inStore = async (mode, fn) => {
    const db = await open();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, mode);
            const req = fn(tx.objectStore(STORE));
            tx.oncomplete = () => resolve(req?.result);
            tx.onerror = tx.onabort = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
};

// Older versions kept them in storage.local; whichever context looks first moves them. A value
// already here is newer.
const moveFromStorage = async () => {
    const old = await browser.storage.local.get(SECRET_KEYS);
    const keys = Object.keys(old);
    if (!keys.length) return;
    await inStore('readwrite', store => keys.forEach(key => {
        const req = store.get(key);
        req.onsuccess = () => req.result === undefined && store.put(old[key], key);
    }));
    await browser.storage.local.remove(keys);
};

const withStore = async (mode, fn) => {
    await moveFromStorage();
    return inStore(mode, fn);
};

export const getSecret = async key => ((await usable())
    ? withStore('readonly', store => store.get(key))
    : (await browser.storage.local.get([key]))[key]);
export const setSecret = async (key, value) => ((await usable())
    ? withStore('readwrite', store => { store.put(value, key); })
    : browser.storage.local.set({ [key]: value }));
export const removeSecret = async key => ((await usable())
    ? withStore('readwrite', store => { store.delete(key); })
    : browser.storage.local.remove(key));
