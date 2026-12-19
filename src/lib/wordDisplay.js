// Functions for displaying and speaking words

/**
 * How a word shows: plain text, or a base with its reading as furigana.
 * @returns {{text: string} | {base: string, reading: string}}
 */
export function getDisplayParts(wordData, settings = {}) {
    if (wordData.useKanji || !wordData.ruby) {
        return { text: wordData.native };
    }
    if (settings?.showKanji === false) {
        return { text: wordData.ruby };
    }
    const minViews = settings?.minKanjiViews || 100;
    const allKanjiSeen = [...wordData.native]
        .filter(char => char.match(/[\u4e00-\u9faf]/))
        .every(kanji => (wordData.kanjiViewCounts?.[kanji] || 0) >= minViews);
    return allKanjiSeen
        ? { text: wordData.native }
        : { base: wordData.native, reading: wordData.ruby };
}

/**
 * Format tooltip text for a word
 * @param {Object} wordData - The word data object
 * @param {string} lang - Current language code
 * @returns {string} Tooltip text
 */
export function formatTooltip(wordData, lang) {
    if (lang !== "ja" || !wordData.useKanji) {
        return wordData.native || '';
    }
    
    const frequencies = Object.entries(wordData.kanjiViewCounts || {})
        .map(([kanji, count]) => `${kanji}: seen ${count} times`);
    
    return frequencies.length ? frequencies.join('\n') : wordData.native;
}

/**
 * Speak a word using the browser's speech synthesis
 * @param {string} text - Text to speak
 * @param {string} lang - Language code for speech
 */
export function speakWord(text, lang) {
    if (!window.speechSynthesis) {
        console.error('Speech synthesis not supported');
        return;
    }

    // Cancel any ongoing speech
    window.speechSynthesis.cancel();

    const utterance = new SpeechSynthesisUtterance(text);
    
    // Get available voices
    const voices = window.speechSynthesis.getVoices();
    
    // Try to find the best matching voice
    let voice = voices.find(v => v.lang === lang) ||                  // Exact match
               voices.find(v => v.lang.startsWith(lang)) ||           // Language match
               voices.find(v => v.lang.startsWith(lang.split('-')[0])); // Base language match
               
    if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
    } else {
        utterance.lang = lang;
    }

    // Adjust speech parameters for better clarity
    utterance.rate = 0.9;  // Slightly slower
    utterance.pitch = 1.0;
    utterance.volume = 1.0;

    window.speechSynthesis.speak(utterance);
}
