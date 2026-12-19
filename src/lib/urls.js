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

export const originPattern = value => {
    const { protocol, hostname } = new URL(value);
    return `${protocol}//${hostname}/*`;
};

/**
 * Throws unless the user's own server may get the key: over https (or on this machine) and once
 * its origin is granted, since without the grant a request still goes out if the server allows CORS.
 */
export const checkServerAccess = async value => {
    if (!isSecureUrl(value)) throw new Error(`${value} needs https (plain http only on this machine)`);
    if (!(await browser.permissions.contains({ origins: [originPattern(value)] }))) {
        throw new Error(`No access to ${new URL(value).origin} yet: grant it in the settings`);
    }
};
