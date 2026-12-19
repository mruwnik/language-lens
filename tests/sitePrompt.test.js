import { jest } from '@jest/globals';
import { looksLikeReading, showSitePrompt } from '../src/content/sitePrompt.js';
import { trustedClick } from './trusted.js';

const words = n => Array.from({ length: n }, (_, i) => `word${i}`).join(' ') + '.';

// jsdom has no layout: every element is in view unless placed below.
let below = new Set();
beforeEach(() => {
    document.body.innerHTML = '';
    below = new Set();
    jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
        const top = below.has(this) ? 5000 : 10;
        return { top, bottom: top + 100, left: 100, right: 700, width: 600, height: 100 };
    });
});
afterEach(() => jest.restoreAllMocks());

describe('reading material', () => {
    test('an article with some text, or a few hundred words of prose in view', () => {
        document.body.innerHTML = `<article><p>${words(120)}</p></article>`;
        expect(looksLikeReading()).toBe(true);
        document.body.innerHTML = `<div><p>${words(160)}</p><p>${words(160)}</p></div>`;
        expect(looksLikeReading()).toBe(true);
    });

    test('not menus, short pages, or prose far below the fold', () => {
        document.body.innerHTML = `<nav>${Array.from({ length: 400 }, (_, i) => `<a>link${i}</a>`).join(' ')}</nav><p>${words(40)}</p>`;
        expect(looksLikeReading()).toBe(false);
        document.body.innerHTML = '<article><p>Short.</p></article>';
        expect(looksLikeReading()).toBe(false);
        document.body.innerHTML = `<p>${words(400)}</p>`;
        below.add(document.querySelector('p'));
        expect(looksLikeReading()).toBe(false);
    });
});

describe('the question', () => {
    const hostEl = () => document.body.lastElementChild;
    // The root is closed; tests reach it the way only this extension can.
    let shadow;
    beforeEach(() => {
        const attach = Element.prototype.attachShadow;
        jest.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (init) {
            shadow = attach.call(this, init);
            return shadow;
        });
    });
    const click = (el, isTrusted = true) => (isTrusted ? trustedClick(el) : el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    test('names the site, in a closed root the page cannot restyle', () => {
        showSitePrompt({ host: 'blog.example.com', onAnswer: () => {} });
        expect(Element.prototype.attachShadow).toHaveBeenCalledWith({ mode: 'closed' });
        expect(hostEl().shadowRoot).toBeNull();
        expect(shadow.textContent).toContain('Language Lens on blog.example.com?');
        expect(hostEl().style.getPropertyPriority('position')).toBe('important');
    });

    test.each([['yes', 'Yes'], ['no', 'Not here']])('%s is answered by a real click, and the question goes', (answer, label) => {
        const onAnswer = jest.fn();
        showSitePrompt({ host: 'x.com', onAnswer });
        const button = [...shadow.querySelectorAll('button')].find(b => b.textContent === label);
        click(button, false);
        expect(onAnswer).not.toHaveBeenCalled();
        click(button);
        expect(onAnswer).toHaveBeenCalledWith(answer);
        expect(hostEl()).toBeNull();
    });

    test('beside a narrow column it shows in full, clear of the text', () => {
        // The text ends at 700px; the card, as drawn, starts right of it.
        const rect = Element.prototype.getBoundingClientRect.getMockImplementation();
        Element.prototype.getBoundingClientRect.mockImplementation(function () {
            return this.classList?.contains('card') ? { top: 700, bottom: 760, left: 760, right: 1010, width: 250, height: 60 } : rect.call(this);
        });
        document.body.innerHTML = `<p>${words(50)}</p>`;
        showSitePrompt({ host: 'x.com', onAnswer: () => {} });
        expect(shadow.querySelector('.card').hidden).toBe(false);
        expect(shadow.querySelector('.badge').hidden).toBe(true);
    });

    test('on a narrow screen it waits as a small badge until tapped', () => {
        window.innerWidth = 400;
        showSitePrompt({ host: 'x.com', onAnswer: () => {} });
        expect(shadow.querySelector('.card').hidden).toBe(true);
        click(shadow.querySelector('.badge'));
        expect(shadow.querySelector('.card').hidden).toBe(false);
        window.innerWidth = 1024;
    });

    test('dark pages get a dark question', () => {
        document.body.style.backgroundColor = 'rgb(20, 20, 24)';
        showSitePrompt({ host: 'x.com', onAnswer: () => {} });
        expect(shadow.querySelector('.card').classList.contains('dark')).toBe(true);
        document.body.style.backgroundColor = '';
    });
});
