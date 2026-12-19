import { TOOLTIP_STYLES } from './styles.js';
import { debounce } from '../lib/utils.js';
import { buildMatcher } from '../lib/textProcessing.js';
import { loadVocab, onVocabChanged, recordEvents } from '../lib/vocab.js';
import { speakWord } from '../lib/wordDisplay.js';
import { shouldProcessDomain } from '../lib/settings.js';
import { collectTextNodes, renderNode, restoreOriginals, resetProcessed } from './dom.js';
import { planNodes, piecesFor } from './pipeline.js';
import { createSeenTracker } from './seen.js';

const BLOCKS = 'p, div, article, section, main, header, footer, li, td, h1, h2, h3, h4, h5, h6';

let vocab = { lang: 'ja', words: {}, settings: {} };
let matcher = () => [];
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

/** Streams rewrites from the background; resolves when done or when the port dies. */
const requestRewrites = (sentences, onPartial) => new Promise(resolve => {
    let port;
    try {
        port = browser.runtime.connect();
    } catch (err) {
        console.error('Could not reach background:', err);
        resolve();
        return;
    }
    port.onDisconnect.addListener(() => resolve());
    port.onMessage.addListener(message => {
        if (message.type === 'PARTIAL_RESULT') onPartial(message.rewrites);
        if (message.type === 'TRANSLATION_COMPLETE') {
            port.disconnect();
            resolve();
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
});

const processRoot = async root => {
    const gen = generation;
    const { jobs, sentences } = planNodes(collectTextNodes(root), matcher);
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

const reprocessAll = async newVocab => {
    generation++;
    vocab = newVocab;
    matcher = buildMatcher(Object.keys(vocab.words));
    restoreOriginals(document.body);
    resetProcessed();
    await processRoot(document.body);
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
    await reprocessAll(await loadVocab());
    onVocabChanged(reprocessAll);

    // Content further down is picked up as its blocks approach the viewport.
    const blocks = new IntersectionObserver(entries => entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        blocks.unobserve(entry.target);
        processRoot(entry.target);
    }), { rootMargin: '100px' });
    document.querySelectorAll(BLOCKS).forEach(el => blocks.observe(el));

    const added = new Set();
    const processAdded = debounce(() => {
        const roots = [...added].filter(n => n.isConnected);
        added.clear();
        roots.forEach(root => {
            if (root.nodeType === Node.ELEMENT_NODE) blocks.observe(root);
            processRoot(root);
        });
    }, 500);
    new MutationObserver(mutations => {
        mutations.forEach(m => m.addedNodes.forEach(node => added.add(node)));
        if (added.size) processAdded();
    }).observe(document.body, { childList: true, subtree: true });
};

initialize().catch(err => console.error('Language Lens initialisation failed:', err));
