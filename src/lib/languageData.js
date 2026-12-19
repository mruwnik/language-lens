import { defaultDictionaries } from './defaultDictionaries.js';

/** What a language's stored data is taken to be: until something is saved, its default dictionary. */
export const withDefaults = (lang, stored) => {
    if (stored) return stored;
    const defaults = defaultDictionaries[lang];
    if (defaults) return { words: { ...defaults.words }, settings: { ...defaults.settings } };
    return { words: {}, settings: { voice: `${lang}-${lang.toUpperCase()}` } };
};
