// The once-per-site question "Language Lens on example.com?". Nothing on the page is sent
// anywhere before it is answered yes.

const READING_WORDS = 250;
const ARTICLE_WORDS = 100;
const CARD_WIDTH = 260;

const wordCount = text => (text.match(/[\p{L}\p{N}]+/gu) ?? []).length;

// Paragraphs, not link lists: prose is text in sentences.
const isProse = text => /[.!?。！？]/.test(text) && wordCount(text) >= 8;

const nearView = el => {
    const rect = el.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight * 2;
};

/** An <article> with some text, or a few hundred words of prose in or near view. */
export const looksLikeReading = (doc = document) => {
    const article = doc.querySelector('article');
    if (article && wordCount(article.textContent) >= ARTICLE_WORDS) return true;
    const prose = [...doc.querySelectorAll('p')].filter(p => nearView(p) && isProse(p.textContent));
    return prose.reduce((n, p) => n + wordCount(p.textContent), 0) >= READING_WORDS;
};

const luminance = color => {
    const [r, g, b] = (color.match(/\d+(\.\d+)?/g) ?? []).map(Number);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
};
const isTransparent = color => !color || color === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(color);

const pageIsDark = () => {
    for (const el of [document.body, document.documentElement]) {
        const color = el && getComputedStyle(el).backgroundColor;
        if (!isTransparent(color)) return luminance(color) < 0.4;
    }
    return false;
};

// Where the text being read ends on the right.
const textRight = () => {
    const text = document.querySelector('article') ?? [...document.querySelectorAll('p')].find(nearView);
    return text ? text.getBoundingClientRect().right : window.innerWidth;
};

const STYLES = `
.card, .badge { font: 13px/1.3 system-ui, sans-serif; box-shadow: 0 2px 10px rgba(0,0,0,0.15); }
.card {
    box-sizing: border-box; max-width: ${CARD_WIDTH}px; padding: 8px 10px; border-radius: 8px;
    background: #fff; color: #333; border: 1px solid #d8d8d8;
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px;
}
.text { flex: 1 1 100%; }
.host { font-weight: 600; overflow-wrap: anywhere; }
button {
    font: inherit; padding: 2px 10px; border-radius: 4px; cursor: pointer;
    border: 1px solid #ccc; background: #f6f6f6; color: inherit;
}
button.yes { border-color: #8db88d; }
button:hover { background: #e8f0fe; }
.badge {
    all: unset; box-sizing: border-box; width: 16px; height: 36px; border-radius: 8px 0 0 8px; cursor: pointer;
    background: #fff; color: #555; border: 1px solid #d8d8d8; border-right: none;
    display: flex; align-items: center; justify-content: center; font-size: 11px;
}
.dark { background: #2a2b30; color: #ddd; border-color: #44464d; }
.dark button { background: #35373d; border-color: #50525a; }
.dark button.yes { border-color: #5f8f5f; }
.dark button:hover { background: #3d4250; }
[hidden] { display: none !important; }
`;

const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
};

// Page CSS beats :host rules, but not inline !important ones.
const pin = host => Object.entries({
    all: 'initial', position: 'fixed', right: '12px', bottom: '12px', 'z-index': '2147483647', display: 'block',
}).forEach(([prop, value]) => host.style.setProperty(prop, value, 'important'));

/**
 * Shows the question in a corner and calls onAnswer('yes' | 'no') on a real click. Returns
 * {remove} for when it goes unanswered.
 */
export const showSitePrompt = ({ host: site, onAnswer }) => {
    const host = document.createElement('div');
    pin(host);
    const root = host.attachShadow({ mode: 'closed' });
    const style = el('style');
    style.textContent = STYLES;
    const dark = pageIsDark();
    const card = el('div', `card${dark ? ' dark' : ''}`);
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Language Lens');
    const text = el('span', 'text', 'Language Lens on ');
    text.append(el('span', 'host', site), '?');
    const yes = el('button', 'yes', 'Yes');
    const no = el('button', 'no', 'Not here');
    card.append(text, yes, no);
    // あ: a hint of what it is, on a tab slim enough for a phone's side padding.
    const badge = el('button', `badge${dark ? ' dark' : ''}`, 'あ');
    badge.setAttribute('aria-label', `Language Lens on ${site}?`);
    badge.title = `Language Lens on ${site}?`;
    root.append(style, card, badge);

    const remove = () => host.remove();
    const trusted = fn => event => {
        if (event.isTrusted) fn();
    };
    badge.addEventListener('click', trusted(() => {
        badge.hidden = true;
        card.hidden = false;
    }));
    yes.addEventListener('click', trusted(() => {
        remove();
        onAnswer('yes');
    }));
    no.addEventListener('click', trusted(() => {
        remove();
        onAnswer('no');
    }));
    document.body.appendChild(host);
    // In full only where, as drawn, it stays clear of the text; else a tab at the edge.
    const compact = card.getBoundingClientRect().left < textRight() + 8;
    card.hidden = compact;
    badge.hidden = !compact;
    if (compact) host.style.setProperty('right', '0px', 'important');
    return { remove };
};
