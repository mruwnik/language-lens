// Events as the browser sends them (isTrusted), which a page's dispatchEvent can't. jsdom keeps
// the flag on its internal event and only resets it in the public dispatchEvent.
const impl = o => o[Object.getOwnPropertySymbols(o).find(s => String(s) === 'Symbol(impl)')];

export const dispatchTrusted = (target, event) => {
    impl(event).isTrusted = true;
    impl(target)._dispatch(impl(event));
    return event;
};

export const trustedClick = target => dispatchTrusted(target, new MouseEvent('click', { bubbles: true, cancelable: true }));
