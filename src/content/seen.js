const VISIBLE_RATIO = 0.5;
const DWELL_MS = 1000;

/**
 * Calls onSeen(el) once an element has been at least half visible for a second.
 * View counts feed spaced repetition, so words inserted off-screen must not count.
 */
export const createSeenTracker = onSeen => {
    const timers = new Map();
    const stop = el => {
        clearTimeout(timers.get(el));
        timers.delete(el);
    };
    const observer = new IntersectionObserver(entries => entries.forEach(({ target, isIntersecting, intersectionRatio }) => {
        if (!isIntersecting || intersectionRatio < VISIBLE_RATIO) {
            stop(target);
            return;
        }
        if (timers.has(target)) return;
        timers.set(target, setTimeout(() => {
            timers.delete(target);
            observer.unobserve(target);
            if (target.isConnected) onSeen(target);
        }, DWELL_MS));
    }), { threshold: [VISIBLE_RATIO] });

    return {
        watch: el => observer.observe(el),
        disconnect: () => {
            [...timers.keys()].forEach(stop);
            observer.disconnect();
        },
    };
};
