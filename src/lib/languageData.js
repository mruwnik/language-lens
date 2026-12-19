import { defaultDictionaries } from './defaultDictionaries.js';
import { migrate, VERSION } from './items.js';

/** What a language's stored data is taken to be: until something is saved, its default dictionary. */
export const withDefaults = (lang, stored) => {
    if (stored) return migrate(stored);
    const defaults = defaultDictionaries[lang];
    if (defaults) return migrate({ words: defaults.words, settings: { ...defaults.settings } });
    return { version: VERSION, items: {}, settings: { voice: `${lang}-${lang.toUpperCase()}` } };
};
