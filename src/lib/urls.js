// Keys and tokens go over plain http only to this machine.
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

export const isSecureUrl = value => {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.test(url.hostname));
    } catch {
        return false;
    }
};

export const sameOrigin = (a, b) => {
    try {
        return new URL(a).origin === new URL(b).origin;
    } catch {
        return false;
    }
};
