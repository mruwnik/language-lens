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

export const getSecret = key => withStore('readonly', store => store.get(key));
export const setSecret = (key, value) => withStore('readwrite', store => { store.put(value, key); });
export const removeSecret = key => withStore('readwrite', store => { store.delete(key); });
