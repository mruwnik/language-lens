// API keys and the sync login live in the extension's own IndexedDB. Content scripts can read
// storage.local and get its onChanged events in every page's renderer; they can't reach this.
// (storage.local.setAccessLevel would do, but Firefox has it only for storage.session.)
const SECRET_KEYS = ['openaiApiKey', 'anthropicApiKey', 'googleApiKey', 'openwebuiApiKey', 'syncAuth'];
const STORE = 'secrets';

let db = null;
const open = () => (db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('language-lens', 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
}).catch(err => {
    db = null;
    throw err;
}));

const inStore = async (mode, fn) => {
    const store = await open();
    return new Promise((resolve, reject) => {
        const tx = store.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req?.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
    });
};

// Older versions kept them in storage.local. Whichever context reads first moves them; a value
// already here is newer.
let moved = null;
const moveFromStorage = () => (moved ??= (async () => {
    const old = await browser.storage.local.get(SECRET_KEYS);
    const keys = Object.keys(old);
    if (!keys.length) return;
    await inStore('readwrite', store => keys.forEach(key => {
        const req = store.get(key);
        req.onsuccess = () => req.result === undefined && store.put(old[key], key);
    }));
    await browser.storage.local.remove(keys);
})().catch(err => {
    moved = null;
    throw err;
}));

const withStore = async (mode, fn) => {
    await moveFromStorage();
    return inStore(mode, fn);
};

export const getSecret = key => withStore('readonly', store => store.get(key));
export const setSecret = (key, value) => withStore('readwrite', store => { store.put(value, key); });
export const removeSecret = key => withStore('readwrite', store => { store.delete(key); });
