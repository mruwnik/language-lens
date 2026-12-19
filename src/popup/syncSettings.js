// The popup's sync section. Login runs in the background: the popup closes when the login
// window takes focus, which would end a flow run from here.
import { syncDataRequest } from "../lib/dataConsent.js";
import { isSecureUrl } from "../lib/urls.js";

const SETTINGS_KEY = "syncSettings";
const STATUS_KEY = "syncStatus";
const ACCOUNT_KEY = "syncAccount";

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

// The background stores only the latest status, so a failure hides the previous sync's time.
let signedIn = false;
let stored;
// What this popup is doing or why it couldn't; cleared when the background reports.
let note;

const row = (name, label, value) => {
  const node = document.createElement("div");
  node.className = "sync-row";
  node.dataset.row = name;
  const dt = document.createElement("dt");
  dt.textContent = label;
  const dd = document.createElement("dd");
  dd.textContent = value;
  node.append(dt, dd);
  return node;
};

const when = (at) => (at ? new Date(at).toLocaleString() : "");

const render = () => {
  const box = document.getElementById("syncStatus");
  if (!box) return;
  const state = stored?.state ?? "";
  const loggedIn = signedIn && state !== "login";
  const failed = state === "error" || state === "login";
  const rows = [row("account", "Account", loggedIn ? "Logged in" : "Not logged in")];
  rows[0].dataset.state = loggedIn ? "ok" : "";
  if (state === "ok") rows.push(row("synced", "Last sync", when(stored.at)));
  if (failed) rows.push(row("error", "Last error", [stored.message, when(stored.at)].filter(Boolean).join(" · ")));
  if (note?.message && note.message !== stored?.message) {
    const noteRow = row("note", "", note.message);
    noteRow.dataset.state = note.state ?? "";
    rows.push(noteRow);
  }
  box.replaceChildren(...rows);
  document.getElementById("syncLogin")?.classList.toggle("primary", !loggedIn);
  document.getElementById("syncNow")?.classList.toggle("primary", loggedIn);

  const badge = document.getElementById("syncBadge");
  if (!badge) return;
  const off = document.getElementById("syncBackend")?.value !== "sync";
  const [text, tone] = off ? ["Off", ""]
    : !loggedIn ? ["Logged out", "warning"]
    : failed ? ["Error", "error"]
    : ["On", "ok"];
  badge.textContent = text;
  badge.dataset.state = tone;
};

const showNote = (status) => {
  note = status;
  render();
};

// Moving to another server or deck starts its words over from what that one has. Nothing is
// lost (the schedules stay where they were synced, and switching back brings them back), but
// it should never happen by a stray edit.
const switchPrompt = () => {
  const box = document.createElement("div");
  box.id = "syncSwitch";
  box.className = "sync-switch";
  box.hidden = true;
  const text = document.createElement("p");
  const confirm = document.createElement("button");
  confirm.className = "action-btn confirm";
  confirm.textContent = "Switch";
  const cancel = document.createElement("button");
  cancel.className = "action-btn cancel";
  cancel.textContent = "Cancel";
  box.append(text, confirm, cancel);
  let pending = null;
  const close = () => {
    pending = null;
    box.hidden = true;
  };
  confirm.addEventListener("click", async () => {
    const { apply } = pending ?? {};
    close();
    await apply?.();
  });
  cancel.addEventListener("click", () => {
    pending?.revert();
    close();
  });
  return {
    box,
    get open() { return pending !== null; },
    ask(message, apply, revert) {
      pending = { apply, revert };
      text.textContent = message;
      box.hidden = false;
    },
  };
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
  let settings = await loadSettings();
  // Where this language last synced; kept here so a click can check it synchronously.
  let synced = null;
  const loadSynced = async () => {
    synced = (await browser.storage.local.get(lang))[lang]?.sync ?? null;
  };
  await loadSynced();
  const save = async (changes) => {
    await saveSettings(changes);
    settings = await loadSettings();
  };
  const prompt = switchPrompt();
  byId("syncStatus").after(prompt.box);
  const deckName = () => settings.decks[lang] || lang;
  const leavesServer = (url) => synced?.server === settings.server && url !== settings.server;
  const askServer = (url) => prompt.ask(
    `Switch from ${settings.server} to ${url}? Words here start over with what ${url} has. ` +
      `Their schedules stay on ${settings.server}, and switching back brings them back.`,
    () => save({ server: url }),
    () => { server.value = settings.server; },
  );
  backend.value = settings.enabled ? "sync" : "local";
  server.value = settings.server;
  fields.hidden = !settings.enabled;

  const { [STATUS_KEY]: status, [ACCOUNT_KEY]: account } = await browser.storage.local.get([STATUS_KEY, ACCOUNT_KEY]);
  signedIn = Boolean(account);
  stored = status;
  render();
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(changes[STATUS_KEY] || changes[ACCOUNT_KEY])) return;
    if (changes[ACCOUNT_KEY]) signedIn = Boolean(changes[ACCOUNT_KEY].newValue);
    if (changes[STATUS_KEY]) [stored, note] = [changes[STATUS_KEY].newValue, null];
    render();
  });

  backend.addEventListener("change", async () => {
    fields.hidden = backend.value !== "sync";
    render();
    await save({ enabled: backend.value === "sync" });
  });
  server.addEventListener("change", async () => {
    const url = serverUrl(server.value);
    if (!url && server.value.trim()) return;
    if (url && leavesServer(url)) askServer(url);
    else await save({ server: url ?? "" });
  });
  deck.addEventListener("change", async () => {
    const name = deck.value.trim() || lang;
    const apply = () => save({ decks: { ...settings.decks, [lang]: name !== lang ? name : undefined } });
    if (synced?.deck === deckName() && name !== deckName()) {
      prompt.ask(
        `Switch this language from deck ${deckName()} to ${name}? Words here start over with what ${name} has. ` +
          `Their schedules stay in ${deckName()}, and switching back brings them back.`,
        apply,
        () => { deck.value = deckName(); },
      );
    } else {
      await apply();
    }
  });

  login.addEventListener("click", () => {
    const url = serverUrl(server.value);
    if (!url) {
      showNote({ state: "error", message: "Enter the server's URL first" });
      return;
    }
    if (!isSecureUrl(url)) {
      showNote({ state: "error", message: "The server needs https (plain http only on this machine)" });
      return;
    }
    if (prompt.open || leavesServer(url)) {
      if (!prompt.open) askServer(url);
      return;
    }
    // Must be asked for synchronously in the click, or the browser refuses.
    let granted;
    try {
      granted = browser.permissions.request({
        origins: [`${new URL(url).protocol}//${new URL(url).hostname}/*`],
        ...syncDataRequest(),
      });
    } catch {
      granted = Promise.resolve(false);
    }
    granted.then(async (ok) => {
      if (!ok) {
        const message = syncDataRequest().data_collection
          ? "Sync needs access to the server and permission to share your learning activity"
          : "Access to the server was not granted";
        showNote({ state: "error", message });
        return;
      }
      await save({ server: url, enabled: true });
      backend.value = "sync";
      fields.hidden = false;
      showNote({ state: "", message: "Logging in…" });
      const result = await browser.runtime.sendMessage({ type: "SYNC_LOGIN", server: url });
      if (result?.state !== "ok") showNote(result);
    });
  });
  syncNow.addEventListener("click", async () => {
    showNote({ state: "", message: "Syncing…" });
    // The outcome arrives through storage.
    await browser.runtime.sendMessage({ type: "SYNC_NOW" });
    showNote(null);
  });

  return async (newLang) => {
    lang = newLang;
    settings = await loadSettings();
    await loadSynced();
    deck.value = deckName();
  };
}
