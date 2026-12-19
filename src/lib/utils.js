// Async utilities
export const debounce = (fn, ms) => {
    let timeout;
    return (...args) => {
        clearTimeout(timeout);
        timeout = setTimeout(() => fn(...args), ms);
    };
};

// Within a viewport of the visible area, matching the content script's observer margin.
export const NEAR_VIEWPORT_MARGIN = '100%';

export const isNearViewport = el => {
    const rect = el.getBoundingClientRect();
    return (
        rect.bottom >= -window.innerHeight &&
        rect.top <= window.innerHeight * 2 &&
        rect.right >= -window.innerWidth &&
        rect.left <= window.innerWidth * 2
    );
};
