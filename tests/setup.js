import { jest } from '@jest/globals';
import { IDBFactory } from 'fake-indexeddb';
const { TextEncoder, TextDecoder } = require('util');

global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder;
// jsdom hides Node's; fake-indexeddb needs it.
const v8 = require('v8');
global.structuredClone ??= value => v8.deserialize(v8.serialize(value));

// Mock browser API
global.browser = {
    storage: {
        local: {
            get: jest.fn(),
            set: jest.fn(),
            remove: jest.fn()
        }
    }
};

// Mock speech synthesis
global.speechSynthesis = {
    speak: jest.fn(),
    cancel: jest.fn(),
    getVoices: jest.fn().mockReturnValue([]),
    onvoiceschanged: null
};

global.SpeechSynthesisUtterance = class {
    constructor(text) {
        this.text = text;
    }
};

// Mock localStorage
const localStorageMock = (() => {
    let store = {};
    return {
        getItem: jest.fn(key => store[key]),
        setItem: jest.fn((key, value) => {
            store[key] = value.toString();
        }),
        clear: jest.fn(() => {
            store = {};
        }),
        removeItem: jest.fn(key => {
            delete store[key];
        })
    };
})();
Object.defineProperty(window, 'localStorage', {
    value: localStorageMock
});

// Mock alert and confirm
global.alert = jest.fn();
global.confirm = jest.fn();

// Reset mocks between tests
beforeEach(() => {
    // The extension's own IndexedDB (secrets.js), empty for each test.
    global.indexedDB = new IDBFactory();
    jest.clearAllMocks();
    localStorageMock.clear();
    document.body.innerHTML = '';
}); 