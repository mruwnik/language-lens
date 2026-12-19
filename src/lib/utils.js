// Async utilities
export const debounce = (fn, ms) => {
    let timeout;
    return (...args) => {
        clearTimeout(timeout);
        timeout = setTimeout(() => fn(...args), ms);
    };
};

// DOM utilities
export const isVisible = node => {
    if (!node?.parentElement) return false;
    const rect = node.parentElement.getBoundingClientRect();
    return (
        rect.top >= -window.innerHeight &&
        rect.bottom <= window.innerHeight * 2 &&
        rect.left >= -window.innerWidth &&
        rect.right <= window.innerWidth * 2 &&
        getComputedStyle(node.parentElement).display !== 'none' &&
        getComputedStyle(node.parentElement).visibility !== 'hidden'
    );
}; 