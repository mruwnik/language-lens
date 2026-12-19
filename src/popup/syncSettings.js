// The popup's sync section. Login runs in the background: the popup closes when the login
// window takes focus, which would end a flow run from here.
const SETTINGS_KEY = "syncSettings";
const STATUS_KEY = "syncStatus";

const loadSettings = async () => ({
  enabled: false, server: "", decks: {},
  ...(await browser.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY],
});

const saveSettings = async (changes) =>
  browser.storage.local.set({ [SETTINGS_KEY]: { ...(await loadSettings()), ...changes } });

const serverUrl = (value) => {
  try {
    const url = new URL(value.trim());
    return ["http:", "https:"].includes(url.protocol) ? url.href.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
};

export const renderSyncStatus = (status, signedIn) => {
  const box = document.getElementById("syncStatus");
  if (!box) return;
  const text = status?.message ?? (signedIn ? "Logged in" : "Not logged in");
  box.textContent = status?.at ? `${text} (${new Date(status.at).toLocaleString()})` : text;
  box.dataset.state = status?.state ?? "";
};

/** Wires the section; returns `showDeck(lang)` for language switches. */
export async function initSyncSettings() {
  const byId = (id) => document.getElementById(id);
  const backend = byId("syncBackend");
  const server = byId("syncServer");
  const deck = byId("syncDeck");
  const login = byId("syncLogin");
  const syncNow = byId("syncNow");
  const fields = byId("syncFields");
  if (!backend) return () => {};

  let lang = "ja";
  const settings = await loadSettings();
  backend.value = settings.enabled ? "sync" : "local";
  server.value = settings.server;
  fields.hidden = !settings.enabled;

  const { [STATUS_KEY]: status, syncAuth } = await browser.storage.local.get([STATUS_KEY, "syncAuth"]);
  renderSyncStatus(status, Boolean(syncAuth));
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[STATUS_KEY]) renderSyncStatus(changes[STATUS_KEY].newValue, true);
  });

  backend.addEventListener("change", async () => {
    fields.hidden = backend.value !== "sync";
    await saveSettings({ enabled: backend.value === "sync" });
  });
  server.addEventListener("change", async () => {
    const url = serverUrl(server.value);
    if (url || !server.value.trim()) await saveSettings({ server: url ?? "" });
  });
  deck.addEventListener("change", async () => {
    const { decks } = await loadSettings();
    const name = deck.value.trim();
    await saveSettings({ decks: { ...decks, [lang]: name && name !== lang ? name : undefined } });
  });

  login.addEventListener("click", () => {
    const url = serverUrl(server.value);
    if (!url) {
      renderSyncStatus({ state: "error", message: "Enter the server's URL first" });
      return;
    }
    // Must be asked for synchronously in the click, or the browser refuses.
    let granted;
    try {
      granted = browser.permissions.request({ origins: [`${new URL(url).protocol}//${new URL(url).hostname}/*`] });
    } catch {
      granted = Promise.resolve(false);
    }
    granted.then(async (ok) => {
      if (!ok) {
        renderSyncStatus({ state: "error", message: "Access to the server was not granted" });
        return;
      }
      await saveSettings({ server: url, enabled: true });
      backend.value = "sync";
      fields.hidden = false;
      renderSyncStatus({ state: "", message: "Logging in…" });
      const result = await browser.runtime.sendMessage({ type: "SYNC_LOGIN", server: url });
      if (result?.state !== "ok") renderSyncStatus(result);
    });
  });
  syncNow.addEventListener("click", async () => {
    renderSyncStatus({ state: "", message: "Syncing…" });
    renderSyncStatus(await browser.runtime.sendMessage({ type: "SYNC_NOW" }));
  });

  return async (newLang) => {
    lang = newLang;
    const { decks } = await loadSettings();
    deck.value = decks[lang] || lang;
  };
}
