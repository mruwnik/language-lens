import '../lib/browser.js';
import { TOOLTIP_STYLES } from './styles.js';
import { buildMatcher } from '../lib/textProcessing.js';
import { loadVocab, onVocabChanged, recordEvents, eligibleKeys, flushEvents, isBlocked, markWrongHere, learnReading, recordReview, takeReviewSlot } from '../lib/vocab.js';
import { speakWord } from '../lib/wordDisplay.js';
import { loadSiteSettings, siteDecision } from '../lib/settings.js';
import { looksLikeReading, showSitePrompt } from './sitePrompt.js';
import { textHolders, takeText, hasText, releaseText, renderNode, restoreOriginals, resetProcessed, endHover, wordContext, redrawWords, itemOf } from './dom.js';
import { planRuns, piecesFor } from './pipeline.js';
import { createSeenTracker } from './seen.js';
import { createActiveTimer, pickReviewWords, showReviewCard, MIN_WORDS } from './reviewCard.js';

const NEAR_MARGIN = '100%';
const DWELL_MS = 300;
const COALESCE_MS = 50;
const ADDED_DELAY_MS = 500;

let vocab = { lang: 'ja', words: {}, items: {}, options: {}, settings: {} };
let matcher = () => [];
let rank = () => undefined;

// For the review card: items seen here, with the sentence they were first seen in.
const shownHere = new Map();
const hoveredHere = new Set();

const seen = createSeenTracker(el => {
    const item = itemOf(el);
    recordEvents(vocab.lang, [{ item, event: 'shown' }]);
    if (!shownHere.has(item) && wordContext(el)) shownHere.set(item, wordContext(el));
});

const offerReview = async () => {
    const picked = pickReviewWords({ shown: shownHere, words: vocab.items, hovered: hoveredHere });
    if (picked.length < MIN_WORDS || !(await takeReviewSlot())) return;
    showReviewCard(picked, { settings: vocab.settings, onAnswer: (key, grade) => recordReview(vocab.lang, key, grade) });
};

const renderContext = () => ({
    words: vocab.words,
    items: vocab.items,
    settings: vocab.settings,
    onWord: el => seen.watch(el),
    onAsk: item => {
        hoveredHere.add(item);
        recordEvents(vocab.lang, [{ item, event: 'asked' }]);
    },
    onKnew: item => recordEvents(vocab.lang, [{ item, event: 'hard' }]),
    onWrongHere: (item, sentence, fromLlm) => markWrongHere(vocab.lang, item, sentence, fromLlm),
    onReading: (item, reading, sentence) => learnReading(vocab.lang, item, reading, sentence),
    onSpeak: (item, text) => speakWord(text, vocab.lang),
});

// Text is requested once it has been within a viewport of the visible area for a moment, so
// scrolling past sends nothing; leaving before its answer cancels it.
const nearby = new IntersectionObserver(entries => entries.forEach(({ target, isIntersecting }) =>
    (isIntersecting ? arrive : leave)(target)), { rootMargin: NEAR_MARGIN });

// el -> {timer, nodes, request, jobs}: one per watched element with text of its own.
const holders = new Map();
let queued = new Map(); // el -> nodes taken but not sent yet
let flushTimer = null;
const ports = new Set();

const watch = root => textHolders(root).forEach(el => nearby.observe(el));

const finished = el => {
    nearby.unobserve(el);
    holders.delete(el);
};

const arrive = el => {
    if (!holders.has(el)) holders.set(el, {});
    const state = holders.get(el);
    if (state.timer || state.runs) return;
    state.timer = setTimeout(() => {
        state.timer = null;
        // Undisplayed elements are watched as a whole until shown; then their parts are.
        watch(el);
        const runs = takeText(el);
        if (!runs.length) {
            finished(el);
            return;
        }
        state.runs = runs;
        queued.set(el, runs);
        flushTimer ??= setTimeout(flush, COALESCE_MS);
    }, DWELL_MS);
};

const leave = el => {
    const state = holders.get(el);
    if (!state) return;
    clearTimeout(state.timer);
    state.timer = null;
    if (queued.delete(el)) {
        releaseText(state.runs.flat());
        state.runs = null;
    } else {
        state.request?.cancel(el);
    }
};

const inViewport = el => {
    const rect = el.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
};

// Text found close together goes out as one request, which keeps the background's batches
// full. The delay is fixed from the first element, so a steady stream can't postpone it.
const flush = () => {
    flushTimer = null;
    const items = [...queued];
    queued = new Map();
    if (items.length) request(items);
};

// A page that keeps making text would otherwise make paid calls without end.
const SENTENCES_PER_MINUTE = 100;
let sentAt = [];
const allowance = () => {
    const now = Date.now();
    sentAt = sentAt.filter(t => now - t < 60000);
    return SENTENCES_PER_MINUTE - sentAt.length;
};

const request = items => {
    const ownerOf = new Map(items.flatMap(([el, runs]) => runs.map(run => [run, el])));
    const { jobs, sentences } = planRuns(items.flatMap(([, runs]) => runs), matcher, rank);
    const jobsOf = new Map(items.map(([el]) => [el, new Set()]));
    jobs.forEach(job => jobsOf.get(ownerOf.get(job.run)).add(job));
    items.forEach(([el]) => {
        if (!jobsOf.get(el).size) finished(el);
    });
    if (!sentences.length) return;
    const sent = sentences.slice(0, Math.max(0, allowance()));
    sent.forEach(() => sentAt.push(Date.now()));
    // Over the allowance: null, the answer that means "replace locally".
    const rewrites = Object.fromEntries(sentences.slice(sent.length).map(s => [s.id, null]));

    let port;
    try {
        port = browser.runtime.connect();
    } catch (err) {
        console.error('Could not reach background:', err);
        return;
    }
    ports.add(port);
    const waiting = new Set(jobs);
    let connected = true;
    const close = () => {
        ports.delete(port);
        port.disconnect();
    };
    const jobDone = job => {
        waiting.delete(job);
        const el = ownerOf.get(job.run);
        const mine = jobsOf.get(el);
        mine.delete(job);
        if (!mine.size && holders.get(el)?.jobs === mine) {
            finished(el);
            // Text added while this was pending.
            if (hasText(el)) nearby.observe(el);
        }
        if (!waiting.size) close();
    };
    const self = {
        cancel: el => {
            const dropped = [...jobsOf.get(el)].filter(job => waiting.has(job));
            dropped.forEach(job => waiting.delete(job));
            const stillWanted = new Set([...waiting].flatMap(job => job.parts.map(p => p.id)));
            const ids = [...new Set(dropped.flatMap(job => job.parts.map(p => p.id)))]
                .filter(id => !stillWanted.has(id) && !(id in rewrites));
            if (ids.length && connected) port.postMessage({ type: 'CANCEL', ids });
            releaseText(dropped.flatMap(job => job.nodes));
            const state = holders.get(el);
            if (state) Object.assign(state, { runs: null, request: null, jobs: null });
            if (!waiting.size) close();
        },
    };
    items.forEach(([el]) => {
        if (jobsOf.get(el).size) Object.assign(holders.get(el), { request: self, jobs: jobsOf.get(el) });
    });

    // A run is rendered once, when all its sentences are answered, so offsets stay valid.
    // Its English stays until then: null answers (definite failures) get the local fallback.
    const renderAnswered = () => {
        const ctx = renderContext();
        [...waiting].forEach(job => {
            if (!job.parts.every(p => p.id in rewrites)) return;
            const unchanged = job.nodes.filter((node, i) => node.nodeValue === job.texts[i] && node.parentNode);
            if (unchanged.length === job.nodes.length) piecesFor(job, rewrites).forEach((pieces, node) => renderNode(node, pieces, ctx));
            // The changed nodes stay taken, so text that keeps changing isn't asked for again and again.
            else releaseText(unchanged);
            jobDone(job);
        });
    };
    port.onMessage.addListener(message => {
        if (message.type !== 'PARTIAL_RESULT') return;
        Object.assign(rewrites, message.rewrites);
        renderAnswered();
    });
    // Unanswered text (the background restarted) goes back to being watched, to be asked again.
    port.onDisconnect.addListener(() => {
        connected = false;
        ports.delete(port);
        const orphans = new Set([...waiting].map(job => ownerOf.get(job.run)));
        orphans.forEach(el => {
            self.cancel(el);
            nearby.unobserve(el);
            nearby.observe(el);
        });
    });

    const visibleIds = new Set(jobs.filter(job => inViewport(ownerOf.get(job.run))).flatMap(job => job.parts.map(p => p.id)));
    const keys = new Set(sent.flatMap(s => s.candidates.map(c => c.key)));
    if (sent.length) {
        port.postMessage({
            type: 'REWRITE',
            payload: {
                sentences: sent.map(s => ({ ...s, visible: visibleIds.has(s.id) })),
                vocab: Object.fromEntries([...keys].map(k => [k, vocab.options[k]])),
                lang: vocab.lang,
                grammarLevel: vocab.settings.grammarLevel ?? 0,
            },
        });
    }
    if (sent.length < sentences.length) renderAnswered();
};

/** Items whose furigana alone changed, or null when anything else did (matching, words, settings). */
const furiganaChanges = (from, to) => {
    if (from.lang !== to.lang || JSON.stringify(from.settings) !== JSON.stringify(to.settings)) return null;
    const ids = Object.keys(to.items);
    if (ids.length !== Object.keys(from.items).length || ids.some(id => !Object.hasOwn(from.items, id))) return null;
    const changed = new Set();
    for (const id of ids) {
        const [a, b] = [from.items[id], to.items[id]];
        if (a.native !== b.native || a.gloss !== b.gloss || JSON.stringify(a.keys) !== JSON.stringify(b.keys)) return null;
        if (a.useKanji !== b.useKanji || a.ruby !== b.ruby) changed.add(id);
    }
    return changed;
};

// A word's furigana going is the common change (stability passing 21 days, in every tab):
// redrawing its words keeps the page, its hovers and its rewrites.
const onVocab = newVocab => {
    if (!running) {
        vocab = newVocab;
        return;
    }
    const changed = furiganaChanges(vocab, newVocab);
    if (!changed) return reprocessAll(newVocab);
    vocab = newVocab;
    redrawWords(changed, vocab.items, vocab.settings);
};

const reprocessAll = newVocab => {
    vocab = newVocab;
    const eligible = eligibleKeys(vocab);
    const ranks = new Map(eligible.map((key, i) => [key, i]));
    rank = key => ranks.get(key);
    const matchAll = buildMatcher(eligible);
    // Each candidate carries the items it may show; one marked "wrong here" is never offered
    // for that sentence again.
    matcher = text => matchAll(text)
        .map(c => ({ ...c, items: vocab.options[c.key].map(o => o.item).filter(id => !isBlocked(text, id)) }))
        .filter(c => c.items.length);
    // Disconnecting cancels everything those requests still wanted.
    [...ports].forEach(port => port.disconnect());
    ports.clear();
    holders.forEach(state => clearTimeout(state.timer));
    holders.clear();
    queued = new Map();
    clearTimeout(flushTimer);
    flushTimer = null;
    nearby.disconnect();
    seen.reset();
    restoreOriginals(document.body);
    resetProcessed();
    watch(document.body);
};

// ---- Where to run ---------------------------------------------------------------------------
// Nothing on a page goes to the LLM until the site is allowed: on a site never decided, a small
// question asks once. Pages with a password field, and paths the settings skip (also after
// single-page-app navigation), are left alone.
const SITE_KEYS = ['domainMode', 'domainList', 'skipSensitiveDomains', 'sitePrompts'];
const PROMPT_CHECK_MS = 1500;
const IGNORED_AFTER_MS = 60000;

let running = false;
let started = false;
let lastHref = window.location.href;
let question = null; // {remove, answered} while the question is up
let asked = false;

const hasPasswordField = () => Boolean(document.querySelector('input[type="password" i]'));

const halt = () => {
    running = false;
    endHover();
    [...ports].forEach(port => port.disconnect());
    ports.clear();
    holders.forEach(state => clearTimeout(state.timer));
    holders.clear();
    queued = new Map();
    clearTimeout(flushTimer);
    flushTimer = null;
    nearby.disconnect();
    restoreOriginals(document.body);
    resetProcessed();
};

const run = async () => {
    running = true;
    if (!started) {
        started = true;
        const style = document.createElement('style');
        style.textContent = TOOLTIP_STYLES;
        document.head.appendChild(style);
        onVocabChanged(onVocab);
        createActiveTimer({ onThreshold: () => offerReview().catch(err => console.error('Review card failed:', err)) });
    }
    const loaded = await loadVocab();
    if (running) reprocessAll(loaded);
};

const answer = decision => {
    if (!question) return;
    clearTimeout(question.timer);
    question = null;
    browser.runtime.sendMessage({ type: 'SITE_DECISION', decision })
        .then(reconsider)
        .catch(err => console.error('Language Lens could not save the answer:', err));
};

const ask = () => {
    if (question || asked) return;
    if (hasPasswordField() || !looksLikeReading()) {
        // Pages often fill in after load; try again while reading.
        if (!ask.retry) {
            ask.retry = true;
            window.addEventListener('scroll', () => setTimeout(ask, PROMPT_CHECK_MS), { once: true, passive: true });
        }
        return;
    }
    asked = true;
    const prompt = showSitePrompt({ host: window.location.hostname, onAnswer: answer });
    question = { remove: prompt.remove, timer: setTimeout(() => answer('ignored'), IGNORED_AFTER_MS) };
};

async function reconsider() {
    const decision = siteDecision(window.location.href, await loadSiteSettings());
    const go = decision === 'process' && !hasPasswordField();
    if (go && !running) await run();
    else if (!go && running) halt();
    if (decision === 'ask' && !running) ask();
    else if (question) {
        question.remove();
        clearTimeout(question.timer);
        question = null;
    }
}

const onPageChanged = () => {
    if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        asked = false;
        return reconsider();
    }
    if (running && hasPasswordField()) halt();
    return null;
};

const initialize = async () => {
    if (document.readyState === 'loading') {
        await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve));
    }
    window.addEventListener('pagehide', () => {
        answer('ignored');
        endHover();
        flushEvents();
    });
    window.addEventListener('popstate', onPageChanged);
    window.addEventListener('hashchange', onPageChanged);
    browser.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && SITE_KEYS.some(key => key in changes)) return reconsider();
        return null;
    });

    // Collecting is costly, so added nodes are gathered for a while; not debounced, since
    // pages that never stop changing would starve it. Single-page apps navigate without a
    // load, so each batch also checks where the page now is.
    const added = new Set();
    let addedTimer = null;
    new MutationObserver(mutations => {
        mutations.forEach(m => m.addedNodes.forEach(node => added.add(node)));
        if (!added.size || addedTimer) return;
        addedTimer = setTimeout(() => {
            addedTimer = null;
            const roots = [...added].filter(n => n.isConnected);
            added.clear();
            onPageChanged();
            if (running) roots.forEach(watch);
        }, ADDED_DELAY_MS);
    }).observe(document.body, { childList: true, subtree: true });

    await reconsider();
};

initialize().catch(err => console.error('Language Lens initialisation failed:', err));
