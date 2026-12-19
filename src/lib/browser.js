// Chrome's MV3 APIs return promises like Firefox's `browser`, which is all this extension uses.
globalThis.browser ??= globalThis.chrome;
