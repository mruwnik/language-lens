const VISIBLE_RATIO = 0.5;
const DWELL_MS = 1000;

/**
 * Calls onSeen(el) once an element has been at least half visible for a second while the tab
 * is visible. View counts feed spaced repetition, so words nobody could see must not count.
 */
export const createSeenTracker = onSeen => {
    const inView = new Set();
    const timers = new Map();
    const stop = el => {
        clearTimeout(timers.get(el));
        timers.delete(el);
    };
    const start = el => {
        if (timers.has(el) || document.visibilityState !== 'visible') return;
        timers.set(el, setTimeout(() => {
            timers.delete(el);
            inView.delete(el);
            observer.unobserve(el);
            if (el.isConnected) onSeen(el);
        }, DWELL_MS));
    };
    const observer = new IntersectionObserver(entries => entries.forEach(({ target, isIntersecting, intersectionRatio }) => {
        if (isIntersecting && intersectionRatio >= VISIBLE_RATIO) {
            inView.add(target);
            start(target);
            return;
        }
        inView.delete(target);
        stop(target);
        if (!target.isConnected) observer.unobserve(target);
    }), { threshold: [VISIBLE_RATIO] });

    // The observer doesn't report again when the tab comes back, so restart from what was in view.
    const onVisibility = () => {
        if (document.visibilityState === 'visible') inView.forEach(start);
        else [...timers.keys()].forEach(stop);
    };
    document.addEventListener('visibilitychange', onVisibility);

    return {
        watch: el => observer.observe(el),
        /** Forgets every element, e.g. when the page's words are re-rendered. */
        reset: () => {
            [...timers.keys()].forEach(stop);
            inView.clear();
            observer.disconnect();
        },
    };
};
