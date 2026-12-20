export const SPEAKER_ICON_PATH = "M14,3.23V5.29C16.89,6.15 19,8.83 19,12C19,15.17 16.89,17.84 14,18.7V20.77C18,19.86 21,16.28 21,12C21,7.72 18,4.14 14,3.23M16.5,12C16.5,10.23 15.5,8.71 14,7.97V16C15.5,15.29 16.5,13.76 16.5,12M3,9V15H7L12,20V4L7,9H3Z";

export const TOOLTIP_STYLES = `
.language-lens-word {
    position: relative;
    cursor: help;
}
.language-lens-tooltip {
    position: absolute;
    background: white;
    border: 1px solid #ccc;
    border-radius: 4px;
    padding: 8px;
    font-size: 14px;
    font-style: normal;
    font-weight: normal;
    line-height: 1.4;
    min-width: 120px;
    box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    z-index: 2147483647;
    max-width: 300px;
    opacity: 0;
    visibility: hidden;
    transform: translateY(10px);
    transition: opacity 0.2s, transform 0.2s, visibility 0s linear 0.2s;
    left: 0;
    top: calc(100% + 5px);
}
.language-lens-word:hover .language-lens-tooltip {
    opacity: 1;
    visibility: visible;
    transform: translateY(0);
    transition-delay: 0s;
}
.language-lens-tooltip::before {
    content: '';
    position: absolute;
    left: -10px;
    right: -10px;
    height: 20px;
    bottom: 100%;
}
/* Kanji stay together under a longer reading instead of spreading to its width. */
.language-lens-word ruby {
    ruby-align: center;
}
.language-lens-grammar {
    color: #8a4b08;
}
`;

// Inside the tooltip's closed shadow root, where page CSS can't restyle the answers.
export const TOOLTIP_INNER_STYLES = `
/* Kanji stay together under a longer reading instead of spreading to its width. */
ruby {
    ruby-align: center;
}
.language-lens-tooltip-original {
    display: block;
    color: #666;
    font-style: italic;
    margin-bottom: 8px;
    padding-bottom: 8px;
    border-bottom: 1px solid #eee;
}
.language-lens-tooltip-translations {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.language-lens-translation-item {
    display: flex;
    align-items: center;
    gap: 8px;
}
.language-lens-translation-text {
    font-weight: 500;
}
.language-lens-translation-reading {
    color: #222;
    font-size: 28px;
    line-height: 1.6;
    white-space: nowrap;
}
.language-lens-translation-reading rt {
    font-size: 0.5em;
    color: #555;
}
.language-lens-entry,
.language-lens-note {
    display: block;
    font-size: 12px;
    color: #666;
}
.language-lens-speak-icon svg {
    display: inline-block;
    vertical-align: middle;
    margin-left: 4px;
}
.language-lens-speak-icon {
    all: unset;
    display: inline-flex;
    align-items: center;
    cursor: pointer;
    color: #666;
    transition: color 0.2s;
    margin-left: auto;
}
.language-lens-speak-icon:hover {
    color: #007bff;
}
.language-lens-speak-icon:focus-visible {
    outline: 1px solid #007bff;
}
.language-lens-answers {
    display: flex;
    flex-wrap: nowrap;
    gap: 10px;
    margin-top: 4px;
}
.language-lens-answer {
    all: unset;
    font: 11px/1.4 system-ui, sans-serif;
    white-space: nowrap;
    padding: 0 2px;
    color: #666;
    cursor: pointer;
}
.language-lens-answer:hover:not(:disabled) {
    color: #007bff;
    text-decoration: underline;
}
.language-lens-answer:focus-visible {
    outline: 1px solid #007bff;
}
.language-lens-answer:disabled {
    opacity: 0.4;
    cursor: default;
}
`;
