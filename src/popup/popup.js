import "../lib/browser.js";
import { defaultDictionaries } from "../lib/defaultDictionaries.js";
import { withDefaults, readLanguage } from "../lib/languageData.js";
import { wordsView } from "../lib/items.js";
import { initSyncSettings } from "./syncSettings.js";
import {
  getAvailableModels,
  chooseModels,
  loadLlmSettings,
  loadSiteSettings,
  saveLlmSettings,
  loadKey
} from "../lib/settings.js";
import { initSiteSwitch } from "./siteSwitch.js";
import { LLM_PROVIDERS, MODEL_PRICES, SENSITIVE_DOMAINS } from "../lib/constants.js";
import { loadTokenCounts, spendingLimits, formatLimitAmount, getDateKey } from "../lib/tokenCounter.js";
import { formatTooltip, getDisplayParts, rubySegments, speakWord } from "../lib/wordDisplay.js";
import { debounce } from "../lib/utils.js";
import { isSecureUrl, originPattern } from "../lib/urls.js";
import { dailyUsage, formatCost, formatTokens } from "../lib/usage.js";

export const MESSAGES = {
  REQUIRED_FIELDS: "English and translation are required!",
  WORD_EXISTS: "This word already exists!",
  SUGGESTION_ERROR: "Error getting suggestions. Please try again.",
  NO_WORDS_FOR_SUGGESTIONS: "Please add some words first to get suggestions based on your vocabulary.",
  NO_NEW_SUGGESTIONS: "No new words to suggest. Try adding more words to your vocabulary first.",
  IMPORT_ERROR: "Error importing words. Please check the file format.",
  EXPORT_ERROR: "Error exporting words.",
  INVALID_URL: "Base URL must be a full https URL (plain http only on this machine).",
  PERMISSION_NEEDED: "Click Refresh to allow access to this server.",
  PERMISSION_DENIED: "Access to that server wasn't granted. If this popup closed, use the settings page (Import opens it).",
};

const UNDO_TIMEOUT_MS = 5000;
const STATUS_TIMEOUT_MS = 6000;

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

let statusTimeout;
export const showStatus = (message, type = "error") => {
  const status = document.getElementById("status");
  if (!status) return;
  status.textContent = message;
  status.className = `status ${type}`;
  clearTimeout(statusTimeout);
  statusTimeout = setTimeout(() => {
    status.textContent = "";
    status.className = "status";
  }, STATUS_TIMEOUT_MS);
};

const notifySettingsChanged = () =>
  browser.runtime.sendMessage({ type: "SETTINGS_UPDATED" })
    .catch(error => console.error("Error notifying background:", error));

export const createWord = (native, ruby) => ({
  native,
  ...(ruby && { ruby }),
  viewCount: 0,
});

export const validateNewWord = (en, translation, words) => {
  if (!en || !translation) return MESSAGES.REQUIRED_FIELDS;
  if (Object.hasOwn(words, en)) return MESSAGES.WORD_EXISTS;
  return null;
};

export const clearInputs = (...inputs) =>
  inputs.forEach((input) => (input.value = ""));

export const loadLanguageData = async (lang) => {
  const data = withDefaults(lang, await readLanguage(lang));
  return { ...data, words: wordsView(data, { withRetired: true }) };
};

// Tabs bump view counts while the popup is open, so edits are sent as changes for the
// background to apply in turn (see vocabStore.js), never as a saved copy.
const updateVocab = async (lang, update) =>
  (await browser.runtime.sendMessage({ type: "UPDATE_VOCAB", lang, update })).data;

export const addWord = async (lang, en, native, ruby) => {
  const data = await loadLanguageData(lang);
  const error = validateNewWord(en, native, data.words);
  if (!error) await updateVocab(lang, { words: { [en]: createWord(native, ruby) }, onlyNew: true });
  return { error };
};

const currentSearch = () => document.getElementById("wordSearch")?.value || "";

export const refreshWords = async (lang) => renderWords(lang, await loadLanguageData(lang));

export const wordMatchesSearch = (english, wordData, searchTerm) => {
  if (!searchTerm) return true;
  const term = searchTerm.toLowerCase();
  return [english, wordData.ruby, wordData.native]
    .some((text) => (text || "").toLowerCase().includes(term));
};

const updateHeader = (lang, data) => {
  const header = document.querySelector(".word-item.word-header");
  if (!header) return;

  const isJapanese = lang === "ja";
  const reading = el("div", { textContent: isJapanese ? "Reading" : "Translation" });
  header.replaceChildren(
    el("div", { textContent: "English" }),
    reading,
    el("div"),
    el("div", { textContent: isJapanese ? "Kanji" : "" }),
    el("div"),
    el("div"),
  );
  if (!isJapanese) return;

  const showKanji = data.settings?.showKanji ?? true;
  const toggle = el("button", {
    className: `kanji-toggle${showKanji ? " active" : ""}`,
    title: "Toggle Global Kanji Display",
    textContent: "漢字",
  });
  toggle.addEventListener("click", async () => {
    await updateVocab(lang, { settings: { showKanji: !showKanji } });
    refreshWords(lang);
  });
  reading.append(" ", toggle);
};

const displayNodes = (data, settings) => {
  const parts = getDisplayParts(data, settings);
  if (!parts.reading) return [parts.text];
  return rubySegments(parts.base, parts.reading).map(({ text, reading }) =>
    reading ? el("ruby", {}, text, el("rt", { textContent: reading })) : text);
};

const showUndoMessage = (lang, key, wordData) => {
  const wordList = document.getElementById("wordList");
  let container = document.querySelector(".undo-container");
  if (!container) {
    container = el("div", { className: "undo-container" });
    wordList.parentNode.insertBefore(container, wordList);
  }

  const undoBtn = el("button", { className: "undo-btn", textContent: "Undo" });
  const message = el("div", { className: "undo-message" },
    el("span", { textContent: `"${key}" deleted` }), undoBtn);
  container.prepend(message);

  const dismiss = () => {
    message.remove();
    if (container.children.length === 0) container.remove();
  };
  const timeout = setTimeout(dismiss, UNDO_TIMEOUT_MS);

  undoBtn.addEventListener("click", async () => {
    clearTimeout(timeout);
    dismiss();
    await updateVocab(lang, { words: { [key]: wordData }, onlyNew: true });
    refreshWords(lang);
  });
};

const wordRow = (lang, key, data, settings) => {
  const kanjiToggle = lang === "ja" && data.ruby
    ? el("button", {
        className: `kanji-toggle${data.useKanji ? " active" : ""}`,
        title: "Toggle Kanji for this word",
        textContent: data.useKanji ? "✓" : "✗",
      })
    : el("div");
  const deleteBtn = el("button", { className: "delete-btn", title: "Delete this word", textContent: "×" });
  // Retiring keeps the item and its history (and syncs); restoring brings it back.
  const retireBtn = el("button", {
    className: "retire-btn",
    title: data.retired ? "Show this word on pages again" : "Stop showing this word on pages",
    textContent: data.retired ? "restore" : "retire",
  });
  const speakBtn = el("button", { className: "speak-btn", title: "Say it", textContent: "🔊" });

  kanjiToggle.addEventListener("click", async () => {
    await updateVocab(lang, { words: { [key]: { ...data, useKanji: !data.useKanji } } });
    refreshWords(lang);
  });

  retireBtn.addEventListener("click", async () => {
    renderWords(lang, await updateVocab(lang, { retire: { [data.item]: !data.retired } }));
  });

  deleteBtn.addEventListener("click", async () => {
    renderWords(lang, await updateVocab(lang, { words: { [key]: null } }));
    showUndoMessage(lang, key, data);
  });

  speakBtn.addEventListener("click", () =>
    speakWord(data.native || data.ruby, settings.voice));

  return el("div", { className: `word-item${data.retired ? " retired" : ""}` },
    el("div", { className: "word-key", title: key, textContent: key }),
    el("div", { className: "word-native", title: formatTooltip(data, lang) }, ...displayNodes(data, settings)),
    speakBtn,
    kanjiToggle,
    retireBtn,
    deleteBtn,
  );
};

export const renderWords = (lang, data, searchTerm = currentSearch()) => {
  const wordList = document.getElementById("wordList");
  if (!wordList) return;

  updateHeader(lang, data);
  const settings = data.settings || {};
  wordList.replaceChildren(...Object.entries(data.words)
    .filter(([english, wordData]) => wordMatchesSearch(english, wordData, searchTerm))
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, wordData]) => wordRow(lang, key, wordData, settings)));
};

export const handleAddWord = async (lang, { newEnglish, newTranslation, newFurigana }) => {
  const { error } = await addWord(
    lang,
    newEnglish.value.trim(),
    newTranslation.value.trim(),
    newFurigana.value.trim()
  );
  if (error) {
    showStatus(error);
    return;
  }
  clearInputs(newEnglish, newTranslation, newFurigana);
  refreshWords(lang);
};

export const updateFormPlaceholders = (lang, newTranslation, newFurigana) => {
  const isJapanese = lang === "ja";
  newTranslation.placeholder = "Translation";
  newFurigana.placeholder = "Furigana";
  newFurigana.hidden = !isJapanese;
};

// ---- LLM settings ----

export const renderLlmStatus = (status) => {
  const box = document.getElementById("llmStatus");
  if (!box) return;
  box.hidden = !status?.error;
  box.textContent = status?.error
    ? `LLM unavailable: ${status.error} — using simple replacement (${new Date(status.at).toLocaleString()})`
    : "";
};

const fillSelect = (select, options, value) => {
  select.replaceChildren(...options.map(([optionValue, label]) =>
    el("option", { value: optionValue, textContent: label })));
  select.value = value;
};

export async function populateModels(provider, { force = false } = {}) {
  const settings = await loadLlmSettings();
  const { suggestionModel = "" } = await browser.storage.local.get("suggestionModel");
  const { models, live, error } = await getAvailableModels(provider, {
    apiKey: await loadKey(provider),
    baseUrl: settings.baseUrl,
    force,
  });
  // A slower fetch for a previously selected provider must not win.
  if (document.getElementById("llmProvider").value !== provider) return undefined;
  if (error) showStatus(`Couldn't load ${provider} models (${error}).`);

  const { model, suggestion } = chooseModels(provider, { models, live },
    settings.llmProvider === provider ? settings.llmModel : undefined, suggestionModel);
  const options = model && !models.includes(model) ? [model, ...models] : models;
  const suggestionOptions = suggestion && !options.includes(suggestion) ? [suggestion, ...options] : options;

  fillSelect(document.getElementById("llmModel"), options.map(m => [m, m]), model ?? "");
  fillSelect(document.getElementById("suggestionModel"),
    [["", "Same as main model"], ...suggestionOptions.map(m => [m, m])], suggestion);

  if (model !== settings.llmModel || suggestion !== suggestionModel) {
    await saveLlmSettings({ llmModel: model ?? "", suggestionModel: suggestion });
    notifySettingsChanged();
  }
  return model;
}

const showProviderFields = (provider) => {
  const isOpenWebUI = provider === LLM_PROVIDERS.OPENWEBUI;
  document.getElementById("baseUrlGroup").hidden = !isOpenWebUI;
  document.getElementById("apiKey").placeholder = isOpenWebUI ? "Optional" : "Enter API key...";
};

// Must be called synchronously from a user gesture, or the browser refuses.
const requestOriginPermission = (url) => {
  try {
    return browser.permissions.request({ origins: [originPattern(url)] });
  } catch {
    return Promise.resolve(false);
  }
};

export const normalizeBaseUrl = (value) =>
  isSecureUrl(value.trim()) ? new URL(value.trim()).href.replace(/\/+$/, "") : null;

// Not toFixed: number inputs show its trailing zeros, e.g. "1.0000".
const asMillions = (tokens) => (tokens ? String(Number((tokens / 1_000_000).toFixed(4))) : "");

async function initializeLlmSettings(elements, onModelChange) {
  const settings = await loadLlmSettings();
  elements.llmProvider.value = settings.llmProvider;
  elements.apiKey.value = settings.apiKey || "";
  elements.baseUrl.value = settings.baseUrl;
  showProviderFields(settings.llmProvider);
  if (!settings.apiKey && settings.llmProvider !== LLM_PROVIDERS.OPENWEBUI) {
    elements.LLMDetails.open = true;
  }
  elements.dailyCostLimit.value = settings.dailyCostLimit || "";
  elements.monthlyCostLimit.value = settings.monthlyCostLimit || "";
  elements.dailyUnpricedTokenLimit.value = asMillions(settings.dailyUnpricedTokenLimit);
  elements.monthlyUnpricedTokenLimit.value = asMillions(settings.monthlyUnpricedTokenLimit);
  const sites = await loadSiteSettings();
  elements.domainMode.value = sites.domainMode;
  elements.skipSensitiveDomains.checked = sites.skipSensitiveDomains;
  document.getElementById("sensitiveDomainsSummary").textContent = `Always skipped by default (${SENSITIVE_DOMAINS.length})`;
  document.getElementById("sensitiveDomainList").replaceChildren(
    ...SENSITIVE_DOMAINS.map(pattern => el("li", { textContent: pattern })));
  elements.domainList.value = sites.domainList.join("\n");

  const currentProvider = () => elements.llmProvider.value;

  elements.llmProvider.addEventListener("change", async () => {
    const provider = currentProvider();
    await saveLlmSettings({ llmProvider: provider, llmModel: "", suggestionModel: "" });
    elements.apiKey.value = (await loadKey(provider)) || "";
    showProviderFields(provider);
    onModelChange(await populateModels(provider));
    notifySettingsChanged();
  });

  elements.llmModel.addEventListener("change", async () => {
    await saveLlmSettings({ llmModel: elements.llmModel.value });
    notifySettingsChanged();
    onModelChange(elements.llmModel.value);
  });

  elements.suggestionModel.addEventListener("change", async () => {
    await saveLlmSettings({ suggestionModel: elements.suggestionModel.value });
    notifySettingsChanged();
  });

  elements.apiKey.addEventListener("input", debounce(async () => {
    const provider = currentProvider();
    try {
      await saveLlmSettings({ llmProvider: provider, apiKey: elements.apiKey.value.trim() });
    } catch (error) {
      showStatus(`The API key was not saved: ${error.message}`);
      return;
    }
    notifySettingsChanged();
    onModelChange(await populateModels(provider, { force: true }));
  }, 500));

  // On change, not per keystroke: a half-typed host would get the next request and its key.
  elements.baseUrl.addEventListener("change", async () => {
    const baseUrl = normalizeBaseUrl(elements.baseUrl.value);
    if (!baseUrl) {
      showStatus(MESSAGES.INVALID_URL);
      return;
    }
    await saveLlmSettings({ baseUrl });
    notifySettingsChanged();
    if (!(await browser.permissions.contains({ origins: [originPattern(baseUrl)] }))) {
      showStatus(MESSAGES.PERMISSION_NEEDED, "warning");
      return;
    }
    onModelChange(await populateModels(currentProvider(), { force: true }));
  });

  elements.refreshModels.addEventListener("click", () => {
    const provider = currentProvider();
    const granted = provider === LLM_PROVIDERS.OPENWEBUI
      ? requestOriginPermission(elements.baseUrl.value)
      : Promise.resolve(true);
    granted.then(async (ok) => {
      if (ok) {
        onModelChange(await populateModels(provider, { force: true }));
      } else {
        showStatus(MESSAGES.PERMISSION_DENIED);
      }
    });
  });

  // Empty saves 0, which is no limit; only an unset cap takes the default.
  const saveLimits = debounce(async () => {
    await saveLlmSettings({
      dailyCostLimit: parseFloat(elements.dailyCostLimit.value) || 0,
      monthlyCostLimit: parseFloat(elements.monthlyCostLimit.value) || 0,
      dailyUnpricedTokenLimit: parseFloat(elements.dailyUnpricedTokenLimit.value) * 1_000_000 || 0,
      monthlyUnpricedTokenLimit: parseFloat(elements.monthlyUnpricedTokenLimit.value) * 1_000_000 || 0,
    });
    notifySettingsChanged();
    onModelChange(elements.llmModel.value);
  }, 500);
  [elements.dailyCostLimit, elements.monthlyCostLimit, elements.dailyUnpricedTokenLimit, elements.monthlyUnpricedTokenLimit]
    .forEach(input => input.addEventListener("input", saveLimits));

  const saveDomainSettings = debounce(async () => {
    await saveLlmSettings({
      domainMode: elements.domainMode.value,
      domainList: elements.domainList.value
        .split("\n")
        .map(line => line.trim().replace(/^https?:\/\//, ""))
        .filter(Boolean),
    });
    notifySettingsChanged();
  }, 500);
  elements.domainMode.addEventListener("change", saveDomainSettings);
  elements.domainList.addEventListener("input", saveDomainSettings);
  elements.skipSensitiveDomains.addEventListener("change", async () => {
    await saveLlmSettings({ skipSensitiveDomains: elements.skipSensitiveDomains.checked });
    notifySettingsChanged();
  });

  return populateModels(settings.llmProvider);
}

// ---- Token usage ----

function getLastNDays(n) {
  const today = new Date();
  return Array.from({ length: n }, (_, i) => {
    const date = new Date(today);
    date.setDate(date.getDate() - (n - 1 - i));
    return date.toISOString().split("T")[0];
  });
}

function formatDate(dateStr) {
  return new Date(dateStr).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function getLimitClass(percentage) {
  if (percentage >= 100) return "danger";
  if (percentage >= 80) return "warning";
  return "ok";
}

// Which caps apply depends on the model: dollars if it has a price, tokens if not, none if free.
const showLimitFields = ({ llmProvider, llmModel }) => {
  const free = llmProvider === LLM_PROVIDERS.OPENWEBUI;
  document.getElementById("costLimitGroup").hidden = free;
  document.getElementById("unpricedLimitGroup").hidden = free || Boolean(MODEL_PRICES[llmModel]);
};

async function updateLimitIndicators(model) {
  const { llmProvider } = await loadLlmSettings();
  showLimitFields({ llmProvider, llmModel: model });
  const limits = await spendingLimits({ llmProvider, llmModel: model });
  const indicators = { Daily: "dailyLimitIndicator", Monthly: "monthlyLimitIndicator" };
  Object.values(indicators).forEach(id => { document.getElementById(id).textContent = ""; });

  const alerts = [];
  limits.forEach(({ name, unit, used, limit }) => {
    const percentage = Math.round((used / limit) * 100);
    const amounts = `${formatLimitAmount(unit, used)} / ${formatLimitAmount(unit, limit)}${unit === "usd" ? "" : " tokens"}`;
    const indicatorEl = document.getElementById(indicators[name]);
    indicatorEl.textContent = `${name} ${amounts} (${percentage}%)`;
    indicatorEl.className = "limit-indicator " + getLimitClass(percentage);
    if (percentage >= 80) {
      const type = getLimitClass(percentage);
      alerts.push(el("div", { className: `limit-alert ${type}` },
        el("span", { className: "limit-alert-icon", textContent: type === "danger" ? "⚠️" : "⚡" }),
        `${name} ${unit === "usd" ? "spending" : "tokens"}: ${amounts} (${percentage}%)`));
    }
  });
  document.getElementById("limitAlerts").replaceChildren(...alerts);
}

let usageView = "cost";

async function updateTokenHistogram(model, days = 7) {
  const histogram = document.querySelector(".token-histogram");
  if (!histogram || !model) return;

  const counts = await loadTokenCounts();
  const usage = dailyUsage(counts, getLastNDays(days), model);
  const total = usage.reduce((t, day) => ({
    input: t.input + day.input,
    output: t.output + day.output,
    cost: t.cost + day.cost,
    unpriced: t.unpriced + day.unpriced,
    estimated: t.estimated || day.estimated,
  }), { input: 0, output: 0, cost: 0, unpriced: 0, estimated: false });
  const tokens = total.input + total.output;
  // Cost means nothing when no usage has a known price.
  const view = usageView === "cost" && !(tokens && total.unpriced === tokens) ? "cost" : "tokens";

  document.querySelectorAll("[data-usage-view]").forEach(button =>
    button.setAttribute("aria-pressed", String(button.dataset.usageView === view)));
  document.getElementById("usageTotals").textContent =
    `${total.estimated ? "≈" : ""}${formatCost(total.cost)} · ${formatTokens(total.input)} in / ${formatTokens(total.output)} out`;
  const notes = [];
  if (usageView === "cost" && view === "tokens") notes.push("No known prices for these models, so showing tokens.");
  else if (total.unpriced) notes.push(`${formatTokens(total.unpriced)} tokens from models without a known price aren't in the cost.`);
  if (total.estimated) notes.push(`≈ Some usage was recorded without a model and is priced as ${model}.`);
  document.getElementById("usageNote").textContent = notes.join("\n");
  histogram.classList.toggle("cost-view", view === "cost");

  const tooltip = el("div", { className: "histogram-tooltip" });
  histogram.replaceChildren(tooltip);
  const height = (day) => (view === "cost" ? [day.cost, 0] : [day.input, day.output]);
  // The bars are stacked, so the tallest day's total fills the chart.
  const max = Math.max(0, ...usage.map(day => height(day)[0] + height(day)[1]));
  const barHeight = (value) => (max ? `${(value / max) * 150}px` : "0");

  usage.forEach((day) => {
    const [first, second] = height(day);
    const inputBar = el("div", { className: `histogram-bar ${view === "cost" ? "cost" : "input"}` });
    const outputBar = el("div", { className: "histogram-bar output" });
    inputBar.style.height = barHeight(first);
    outputBar.style.height = barHeight(second);

    [inputBar, outputBar].forEach((bar) => {
      bar.addEventListener("mouseover", (e) => {
        const rect = histogram.getBoundingClientRect();
        tooltip.style.display = "block";
        tooltip.style.left = `${e.pageX - rect.left}px`;
        tooltip.style.top = `${e.pageY - rect.top - 30}px`;
        tooltip.textContent = `${formatDate(day.date)}\n${day.estimated ? "≈" : ""}${formatCost(day.cost)}\n${formatTokens(day.input)} in / ${formatTokens(day.output)} out`;
      });
      bar.addEventListener("mouseout", () => {
        tooltip.style.display = "none";
      });
    });

    histogram.append(el("div", { className: "histogram-day" },
      outputBar, inputBar, el("div", { className: "histogram-label", textContent: formatDate(day.date) })));
  });

  await updateLimitIndicators(model);
}

// ---- Suggestions ----

export async function suggestRelatedWords(lang, words) {
  const currentWords = Object.entries(words).map(([en, data]) => ({
    en,
    native: data.native,
    ruby: data.ruby,
    viewCount: data.viewCount || 0,
  }));
  if (currentWords.length === 0) {
    throw new Error(MESSAGES.NO_WORDS_FOR_SUGGESTIONS);
  }

  const response = await browser.runtime.sendMessage({
    type: "REQUEST_NEW_WORDS",
    payload: { currentWords, language: lang },
  });
  if (!response) throw new Error(MESSAGES.SUGGESTION_ERROR);
  if (response.error) throw new Error(response.error);

  const suggestions = Object.entries(response.newWords || {})
    .filter(([en, data]) => !Object.hasOwn(words, en) && typeof data?.native === "string" && data.native)
    .map(([en, data]) => ({
      en,
      native: data.native,
      ruby: typeof data.ruby === "string" ? data.ruby : undefined,
    }));
  if (suggestions.length === 0) throw new Error(MESSAGES.NO_NEW_SUGGESTIONS);
  return suggestions;
}

function showSuggestionModal(lang, initialSuggestions) {
  let suggestions = initialSuggestions;
  const modal = el("div", { className: "suggestion-modal" });
  const message = el("div", { className: "no-suggestions" });
  const list = el("div", { className: "suggestion-list" });
  const suggestMore = el("button", { className: "modal-button suggest-more", textContent: "Suggest More" });
  const close = el("button", { className: "modal-button close-modal", textContent: "Close" });

  const render = () => {
    list.replaceChildren(...suggestions.map((s) => {
      const add = el("button", { className: "use-suggestion", textContent: "Add" });
      add.addEventListener("click", async () => {
        const { error } = await addWord(lang, s.en, s.native, s.ruby);
        message.textContent = error || "";
        suggestions = suggestions.filter(other => other !== s);
        render();
        refreshWords(lang);
      });
      return el("div", { className: "suggestion-item" },
        el("div", { className: "suggestion-word", textContent: s.en }),
        el("div", { className: "suggestion-translation", textContent: s.ruby ? `${s.native} (${s.ruby})` : s.native }),
        add);
    }));
    if (!suggestions.length && !message.textContent) {
      message.textContent = "No more suggestions available";
    }
  };

  suggestMore.addEventListener("click", async () => {
    suggestMore.disabled = true;
    suggestMore.textContent = "Getting suggestions...";
    try {
      const { words } = await loadLanguageData(lang);
      suggestions = await suggestRelatedWords(lang, words);
      message.textContent = "";
    } catch (error) {
      message.textContent = error.message;
    }
    suggestMore.disabled = false;
    suggestMore.textContent = "Suggest More";
    render();
  });
  close.addEventListener("click", () => modal.remove());

  modal.append(el("div", { className: "suggestion-content" },
    el("h3", { textContent: "Suggested words to learn next:" }),
    list,
    message,
    el("div", { className: "modal-buttons" }, suggestMore, close)));
  document.body.append(modal);
  render();
}

async function handleSuggestWords(lang) {
  const suggestBtn = document.getElementById("suggestWords");
  suggestBtn.disabled = true;
  suggestBtn.textContent = "Getting suggestions...";
  try {
    const { words } = await loadLanguageData(lang);
    showSuggestionModal(lang, await suggestRelatedWords(lang, words));
  } catch (error) {
    console.error("Error getting suggestions:", error);
    showStatus(error.message || MESSAGES.SUGGESTION_ERROR);
  } finally {
    suggestBtn.disabled = false;
    suggestBtn.textContent = "Suggest Related Words";
  }
}

// ---- Import / export ----

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isCount = (value) => Number.isFinite(value) && value >= 0;

const sanitizeEntry = (entry) => {
  if (!isPlainObject(entry) || typeof entry.native !== "string" || !entry.native.trim()) return null;
  if (entry.ruby !== undefined && typeof entry.ruby !== "string") return null;

  const word = { native: entry.native };
  if (entry.ruby) word.ruby = entry.ruby;
  if (typeof entry.useKanji === "boolean") word.useKanji = entry.useKanji;
  word.viewCount = isCount(entry.viewCount) ? entry.viewCount : 0;
  if (isPlainObject(entry.kanjiViewCounts)) {
    word.kanjiViewCounts = Object.fromEntries(
      Object.entries(entry.kanjiViewCounts).filter(([, count]) => isCount(count)));
  }
  return word;
};

export const mergeImportedWords = (existing, imported) => {
  const words = new Map(Object.entries(existing));
  let added = 0, updated = 0, skipped = 0;

  Object.entries(imported).forEach(([en, entry]) => {
    const word = sanitizeEntry(entry);
    if (!word || !en.trim()) {
      skipped++;
      return;
    }
    const current = words.get(en);
    if (current) {
      const { viewCount, kanjiViewCounts, ...fields } = word;
      words.set(en, { ...current, ...fields });
      updated++;
    } else {
      words.set(en, word);
      added++;
    }
  });

  return { words: Object.fromEntries(words), added, updated, skipped };
};

async function importWords(file, fallbackLang, knownLangs) {
  try {
    const importData = JSON.parse(await file.text());
    if (!isPlainObject(importData) || !isPlainObject(importData.words)) {
      throw new Error("Invalid file format");
    }
    const lang = knownLangs.includes(importData.language) ? importData.language : fallbackLang;

    const data = await loadLanguageData(lang);
    const { words, added, updated, skipped } = mergeImportedWords(data.words, importData.words);
    const importedSettings = isPlainObject(importData.settings) ? importData.settings : {};
    await updateVocab(lang, { words, settings: { ...importedSettings, ...data.settings } });

    showStatus(
      `Imported into ${lang}: ${added} added, ${updated} updated` + (skipped ? `, ${skipped} invalid skipped.` : "."),
      skipped ? "warning" : "success");
    return lang;
  } catch (error) {
    console.error("Import error:", error);
    showStatus(MESSAGES.IMPORT_ERROR);
    return null;
  }
}

async function exportWords(lang) {
  try {
    // `words` is what import reads; `items` keeps schedules and history fields.
    const { words: listed, items, settings } = await loadLanguageData(lang);
    // Import reads `words`, and must not bring retired words back.
    const words = Object.fromEntries(Object.entries(listed).filter(([, w]) => !w.retired));
    const { badRewrites = [] } = await browser.storage.local.get("badRewrites");
    const exportData = { language: lang, words, items, settings, badRewrites, exportDate: new Date().toISOString() };
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = el("a", { href: url, download: `language-lens-words-${lang}-${getDateKey()}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  } catch (error) {
    console.error("Export error:", error);
    showStatus(MESSAGES.EXPORT_ERROR);
  }
}

// ---- Main setup ----

document.addEventListener("DOMContentLoaded", async () => {
  const byId = (id) => document.getElementById(id);
  const elements = {
    newEnglish: byId("newEnglish"),
    newTranslation: byId("newTranslation"),
    newFurigana: byId("newFurigana"),
    addWordBtn: byId("addWord"),
    suggestWordsBtn: byId("suggestWords"),
    langSelect: byId("targetLang"),
    wordSearch: byId("wordSearch"),
    llmProvider: byId("llmProvider"),
    llmModel: byId("llmModel"),
    suggestionModel: byId("suggestionModel"),
    refreshModels: byId("refreshModels"),
    baseUrl: byId("baseUrl"),
    timeRange: byId("timeRange"),
    LLMDetails: byId("LLMDetails"),
    apiKey: byId("apiKey"),
    domainMode: byId("domainMode"),
    domainList: byId("domainList"),
    skipSensitiveDomains: byId("skipSensitiveDomains"),
    dailyCostLimit: byId("dailyCostLimit"),
    monthlyCostLimit: byId("monthlyCostLimit"),
    dailyUnpricedTokenLimit: byId("dailyUnpricedTokenLimit"),
    monthlyUnpricedTokenLimit: byId("monthlyUnpricedTokenLimit"),
    exportWords: byId("exportWords"),
    importWords: byId("importWords"),
    importFile: byId("importFile"),
  };

  // This page doubles as the options page: Firefox closes the popup when a
  // file picker opens, so importing only works when it's open in a tab.
  const inTab = Boolean(await browser.tabs?.getCurrent?.());
  document.body.classList.toggle("in-tab", inTab);

  const { lastLanguage } = await browser.storage.local.get("lastLanguage");
  let currentLang = lastLanguage || "ja";

  initSiteSwitch(document.getElementById("siteSwitch")).catch(err => console.error("Site switch failed:", err));
  const showDeck = await initSyncSettings();
  const switchLanguage = async (lang) => {
    currentLang = lang;
    showDeck(lang);
    elements.langSelect.value = lang;
    await browser.storage.local.set({ lastLanguage: lang });
    // The content script only sees words that are in storage.
    if (!(await browser.storage.local.get(lang))[lang] && defaultDictionaries[lang]) {
      await updateVocab(lang, {});
    }
    updateFormPlaceholders(lang, elements.newTranslation, elements.newFurigana);
    refreshWords(lang);
  };

  elements.langSelect.addEventListener("change", () =>
    switchLanguage(elements.langSelect.value.trim().toLowerCase()));
  elements.wordSearch.addEventListener("input", () => refreshWords(currentLang));
  elements.addWordBtn.addEventListener("click", () => handleAddWord(currentLang, elements));
  elements.suggestWordsBtn.addEventListener("click", () => handleSuggestWords(currentLang));
  elements.exportWords.addEventListener("click", () => exportWords(currentLang));

  elements.importWords.addEventListener("click", () => {
    if (inTab) {
      elements.importFile.click();
    } else {
      browser.runtime.openOptionsPage();
      window.close();
    }
  });
  elements.importFile.addEventListener("change", async (e) => {
    const [file] = e.target.files;
    e.target.value = "";
    if (!file) return;
    const knownLangs = [...elements.langSelect.options].map(option => option.value);
    const lang = await importWords(file, currentLang, knownLangs);
    if (lang) switchLanguage(lang);
  });

  switchLanguage(currentLang);

  browser.storage.local.get("llmStatus").then(({ llmStatus }) => renderLlmStatus(llmStatus));
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.llmStatus) renderLlmStatus(changes.llmStatus.newValue);
  });

  // Not awaited: the word list must not wait on a slow models endpoint.
  const showUsage = (model) => updateTokenHistogram(model, parseInt(elements.timeRange.value) || 7);
  elements.timeRange.addEventListener("change", () => showUsage(elements.llmModel.value));
  document.querySelectorAll("[data-usage-view]").forEach(button => button.addEventListener("click", () => {
    usageView = button.dataset.usageView;
    showUsage(elements.llmModel.value);
  }));
  initializeLlmSettings(elements, showUsage).then(showUsage);
});
