import '../lib/browser.js';
import { TOOLTIP_STYLES } from './styles.js';
import { NEAR_VIEWPORT_MARGIN } from '../lib/utils.js';
import { buildMatcher } from '../lib/textProcessing.js';
import { loadVocab, onVocabChanged, recordEvents, eligibleKeys } from '../lib/vocab.js';
import { speakWord } from '../lib/wordDisplay.js';
import { shouldProcessDomain } from '../lib/settings.js';
import { collectTextNodes, renderNode, restoreOriginals, resetProcessed } from './dom.js';
import { planNodes, piecesFor } from './pipeline.js';
import { createSeenTracker } from './seen.js';

const COALESCE_MS = 50;
const ADDED_DELAY_MS = 500;
// Longer than the background can stay silent: its calls time out at 25s and wait for a slot.
const REPLY_TIMEOUT_MS = 60000;

let vocab = { lang: 'ja', words: {}, settings: {} };
let matcher = () => [];
let rank = () => undefined;
// Bumped on vocabulary changes so in-flight requests don't render stale results.
let generation = 0;

const seen = createSeenTracker(el => recordEvents(vocab.lang, [{ key: el.dataset.key, event: 'shown' }]));

const renderContext = () => ({
    words: vocab.words,
    settings: vocab.settings,
    onWord: el => seen.watch(el),
    onHover: key => recordEvents(vocab.lang, [{ key, event: 'hovered' }]),
    onSpeak: (key, text) => {
        speakWord(text, vocab.lang);
        recordEvents(vocab.lang, [{ key, event: 'spoken' }]);
    },
});

/** Streams rewrites from the background; resolves when done, when the port dies, or when it goes quiet. */
const requestRewrites = (sentences, onPartial) => new Promise(resolve => {
    let port;
    try {
        port = browser.runtime.connect();
    } catch (err) {
        console.error('Could not reach background:', err);
        resolve();
        return;
    }
    let quiet;
    const finish = () => {
        clearTimeout(quiet);
        resolve();
    };
    const waitForMore = () => {
        clearTimeout(quiet);
        quiet = setTimeout(() => {
            port.disconnect();
            finish();
        }, REPLY_TIMEOUT_MS);
    };
    port.onDisconnect.addListener(finish);
    port.onMessage.addListener(message => {
        waitForMore();
        if (message.type === 'PARTIAL_RESULT') onPartial(message.rewrites);
        if (message.type === 'TRANSLATION_COMPLETE') {
            port.disconnect();
            finish();
        }
    });
    const keys = new Set(sentences.flatMap(s => s.candidates.map(c => c.key)));
    port.postMessage({
        type: 'REWRITE',
        payload: {
            sentences,
            vocab: Object.fromEntries([...keys].map(k => [k, { native: vocab.words[k].native, ruby: vocab.words[k].ruby }])),
            lang: vocab.lang,
            grammarLevel: vocab.settings.grammarLevel ?? 0,
        },
    });
    waitForMore();
});

const rewriteNodes = async nodes => {
    const gen = generation;
    const { jobs, sentences } = planNodes(nodes, matcher, rank);
    if (!sentences.length) return;

    const rewrites = {};
    const waiting = new Set(jobs);
    // A node is rendered once, when all its sentences are answered, so offsets stay valid.
    const renderReady = force => {
        if (gen !== generation) return;
        const ctx = renderContext();
        [...waiting].forEach(job => {
            if (!force && !job.parts.every(p => p.id in rewrites)) return;
            waiting.delete(job);
            if (job.node.nodeValue !== job.text || !job.node.parentNode) return;
            renderNode(job.node, piecesFor(job, rewrites), ctx);
        });
    };

    await requestRewrites(sentences, partial => {
        Object.assign(rewrites, partial);
        renderReady(false);
    });
    renderReady(true);
};

// Text far from the viewport waits here until it comes near.
const nearby = new IntersectionObserver(entries => entries.forEach(entry => {
    if (!entry.isIntersecting) return;
    nearby.unobserve(entry.target);
    queueRoot(entry.target);
}), { rootMargin: NEAR_VIEWPORT_MARGIN });

// Roots found close together (scrolling, feeds) go out as one request, which keeps the
// background's batches full and the system prompt from being sent per root. The delay is
// fixed from the first root, so a steady stream of roots can't postpone it forever.
let queued = [];
let flushTimer = null;
const queueRoot = root => {
    queued.push(...collectTextNodes(root, el => nearby.observe(el)));
    if (!queued.length || flushTimer) return;
    flushTimer = setTimeout(() => {
        flushTimer = null;
        const nodes = queued;
        queued = [];
        rewriteNodes(nodes);
    }, COALESCE_MS);
};

const reprocessAll = newVocab => {
    generation++;
    vocab = newVocab;
    const eligible = eligibleKeys(vocab);
    const ranks = new Map(eligible.map((key, i) => [key, i]));
    rank = key => ranks.get(key);
    matcher = buildMatcher(eligible);
    clearTimeout(flushTimer);
    flushTimer = null;
    queued = [];
    nearby.disconnect();
    seen.reset();
    restoreOriginals(document.body);
    resetProcessed();
    queueRoot(document.body);
};

const shouldSkip = async () => {
    const path = window.location.pathname.slice(1);
    const url = path ? `${window.location.hostname}/${path}` : window.location.hostname;
    return !(await shouldProcessDomain(url));
};

const initialize = async () => {
    if (await shouldSkip()) return;

    const style = document.createElement('style');
    style.textContent = TOOLTIP_STYLES;
    document.head.appendChild(style);

    if (document.readyState === 'loading') {
        await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve));
    }
    reprocessAll(await loadVocab());
    onVocabChanged(reprocessAll);

    // Collecting is costly, so added nodes are gathered for a while; not debounced, since
    // pages that never stop changing would starve it.
    const added = new Set();
    let addedTimer = null;
    new MutationObserver(mutations => {
        mutations.forEach(m => m.addedNodes.forEach(node => added.add(node)));
        if (!added.size || addedTimer) return;
        addedTimer = setTimeout(() => {
            addedTimer = null;
            const roots = [...added].filter(n => n.isConnected);
            added.clear();
            roots.forEach(queueRoot);
        }, ADDED_DELAY_MS);
    }).observe(document.body, { childList: true, subtree: true });
};

initialize().catch(err => console.error('Language Lens initialisation failed:', err));
