import { createBrowserClient } from '@supabase/ssr';
import type { Session } from '@supabase/supabase-js';
import { fetchWithTimeout, resilientFetch } from '@/lib/resilientFetch';
import { authCookieBase, newestAuthCookies, type StoredCookie } from './authCookies';

import { deadline, record } from '../pwa/startup';

const PFX = 'sb_';

let cookieBlocked = false;
function allCookies() {
  try {
    const cookies = readCookies();
    cookieBlocked = false;
    return cookies;
  } catch {
    cookieBlocked = true;
    record('storage', 'cookies unavailable');
    return [];
  }
}

const decode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value; // some other script's cookie: it must not break reading ours
  }
};

/** Every cookie as the browser lists it. The same name can appear twice, see authCookies.ts. */
const readCookies = (): StoredCookie[] =>
  typeof document === 'undefined'
    ? []
    : document.cookie
        .split(';')
        .filter(Boolean)
        .map((c) => {
          const [name, ...parts] = c.trim().split('=');
          return { name: name.trim(), value: decode(parts.join('=')) };
        })
        .filter((c) => c.name);

const fromStorage = () => {
  try {
    return Object.keys(localStorage)
      .filter((k) => k.startsWith(PFX))
      .map((k) => ({ name: k.slice(PFX.length), value: localStorage.getItem(k) || '' }));
  } catch {
    return [];
  }
};

/**
 * Second copy of the login, in localStorage. On some iPhones the page's own code stops seeing the login cookie while
 * the browser still sends it to the server. With the cookie as the only copy, the app believed it was signed out, the
 * server believed it was signed in, and the user was stuck between the two until the app was reinstalled.
 * The `sb-` prefix matters: every sign-out clears those keys.
 */
const COPY = 'sb-copy:';

const fromCopy = (): StoredCookie[] => {
  try {
    return Object.keys(localStorage)
      .filter((k) => k.startsWith(COPY))
      .map((k) => ({ name: k.slice(COPY.length), value: localStorage.getItem(k) || '' }));
  } catch {
    return [];
  }
};

/** What supabase-js reads: the newest login among the cookies and the copy. */
const storedCookies = () => newestAuthCookies([...allCookies(), ...fromStorage(), ...fromCopy()]);

const setCookie = (name: string, value: string, options?: any) => {
  try {
    // Only force Secure on HTTPS. Plain HTTP (localhost / LAN WebView) drops
    // Secure cookies silently, breaking session persistence.
    // Not `Partitioned`: the server writes this cookie without it, and the browser would keep two separate copies.
    const secure = typeof window !== 'undefined' && window.location.protocol === 'https:';
    let s = `${name}=${encodeURIComponent(value)}; Path=${options?.path || '/'}; SameSite=Lax${secure ? '; Secure' : ''}`;
    if (options?.maxAge) s += `; Max-Age=${options.maxAge}`;
    if (options?.domain) s += `; Domain=${options.domain}`;
    if (options?.expires) s += `; Expires=${new Date(options.expires).toUTCString()}`;
    document.cookie = s;
  } catch {
    // Ignore — cookie writes can throw when third-party cookies are blocked.
  }
};

export const deleteCookie = (name: string) => {
  if (typeof document === 'undefined') return;
  const host = typeof window !== 'undefined' ? window.location.hostname : '';
  const domains = ['', host, host ? `.${host}` : ''].filter(Boolean);
  const variants = [
    'Path=/; SameSite=Lax',
    'Path=/; SameSite=None; Secure',
    'Path=/; SameSite=None; Secure; Partitioned',
  ];
  variants.forEach((attrs) => {
    document.cookie = `${name}=; Max-Age=0; ${attrs}`;
    domains.forEach((domain) => {
      document.cookie = `${name}=; Max-Age=0; Domain=${domain}; ${attrs}`;
    });
  });
};

/**
 * Write a new version of the login cookies and make it the only one: remove both kinds of copy, and any piece the new
 * version does not have, before writing. (Delete first: a browser that ignores `Partitioned` has a single copy, and
 * deleting afterwards would remove the one just written.)
 */
const writeCookies = (cookies: { name: string; value: string; options?: any }[]) => {
  const bases = new Set(cookies.map((c) => authCookieBase(c.name)).filter(Boolean));
  const stale = allCookies()
    .map((c) => c.name)
    .filter((name) => bases.has(authCookieBase(name)));
  new Set([...stale, ...cookies.map((c) => c.name)]).forEach(deleteCookie);
  cookies.forEach(({ name, value, options }) => value && setCookie(name, value, options));
};

/** Save to the cookies and to the copy. An empty value removes it from both. */
const writeLogin = (cookies: { name: string; value: string; options?: any }[]) => {
  const names = new Set(cookies.map((c) => c.name));
  const bases = new Set(cookies.map((c) => authCookieBase(c.name)).filter(Boolean));
  try {
    for (const prefix of [COPY, PFX]) {
      Object.keys(localStorage)
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
        .filter((name) => names.has(name) || bases.has(authCookieBase(name)))
        .forEach((name) => localStorage.removeItem(prefix + name));
    }
    cookies.forEach(({ name, value }) => value && localStorage.setItem(COPY + name, value));
  } catch {
    /* storage full or blocked: the cookies are still written below */
  }
  // Removed chunks must go too, or the server keeps reading an old, expired session ("Unauthorized" on /api calls).
  try {
    writeCookies(cookies);
  } catch {
    record('storage', 'cookie write failed');
  }
};

const COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60; // same as @supabase/ssr

/** On launch, before anything reads the session: leave exactly one login, the newest, in both places. */
function repairLogin() {
  if (typeof document === 'undefined') return;
  const isAuth = (c: StoredCookie) => authCookieBase(c.name) !== null;
  const login = storedCookies().filter(isAuth);
  if (!login.length) return;
  const same = (found: StoredCookie[]) =>
    found.length === login.length &&
    login.every((c) => found.some((f) => f.name === c.name && f.value === c.value));
  // Repair only the missing side. Never erase a good backup to rewrite it.
  const current = same(allCookies().filter(isAuth));
  if (!same(fromCopy().filter(isAuth))) {
    try {
      login.forEach(({ name, value }) => localStorage.setItem(COPY + name, value));
    } catch {
      record('storage', 'backup unavailable');
    }
  }
  if (!current) {
    try {
      writeCookies(login.map((c) => ({ ...c, options: { path: '/', maxAge: COOKIE_MAX_AGE_S } })));
    } catch {
      record('storage', 'cookie repair failed');
    }
  }
}
repairLogin();

/**
 * The whole stored session, from the same place supabase-js reads it. A long session is split into
 * `-auth-token.0`, `.1` … chunks: join them (sending only the first chunk gave the server a broken session).
 * Only printable ASCII can go in a header; anything else is skipped rather than throwing inside fetch.
 */
const getToken = (): string | null => {
  const auth = storedCookies().filter((c) => authCookieBase(c.name) !== null);
  if (!auth.length) return null;
  const whole = auth.find((c) => /-auth-token$/.test(c.name));
  const value = whole
    ? whole.value
    : auth
        .sort((a, b) => Number(a.name.split('.').pop()) - Number(b.name.split('.').pop()))
        .map((c) => c.value)
        .join('');
  return value && /^[\x20-\x7E]+$/.test(value) ? value : null;
};

/**
 * One renewal at a time for the whole tab. The server never renews the session (see server.ts), so an
 * API call made with an expired access token answers 401; we renew here once and retry that call.
 * supabase-js also holds a cross-tab lock while refreshing, so tabs do not race each other.
 */
let renewing: Promise<boolean> | null = null;
function renewSession(): Promise<boolean> {
  if (!renewing) {
    renewing = (async () => {
      try {
        return (await checkSession()).status === 'ok'; // refreshes only if expired
      } catch {
        return false;
      } finally {
        setTimeout(() => {
          renewing = null;
        }, 2000);
      }
    })();
  }
  return renewing;
}

export type SessionCheck =
  | { status: 'ok'; session: Session }
  /** There is no stored session any more: sign in again. */
  | { status: 'signed-out'; session: null }
  /** A session is stored but could not be renewed right now. Still signed in: try again. */
  | { status: 'network'; session: null };

const SESSION_TIMEOUT_MS = 15_000;

/**
 * The one way to ask "is this user signed in?". `getSession()` alone answers `session: null` both when the user is
 * signed out and when the token could not be renewed because the phone had no signal for a second.
 */
let checking: Promise<SessionCheck> | null = null;
export function checkSession(): Promise<SessionCheck> {
  if (!checking)
    checking = readSession().finally(() => {
      checking = null;
    });
  return checking;
}

async function readSession(): Promise<SessionCheck> {
  const start = Date.now();
  try {
    const auth = createClient().auth;
    (auth as unknown as { lastRefreshFailure?: unknown }).lastRefreshFailure = null;
    const result = await deadline(() => auth.getSession(), SESSION_TIMEOUT_MS);
    if (result?.data.session) {
      record('session', 'ready', start);
      return { status: 'ok', session: result.data.session };
    }
    if (
      result &&
      !getToken() &&
      !cookieBlocked &&
      (!result.error || [400, 401, 403].includes(result.error.status || 0))
    ) {
      record('session', 'signed out', start);
      return { status: 'signed-out', session: null };
    }
    record('session', result ? 'unavailable' : 'timeout', start, result?.error?.status);
  } catch {
    record('session', 'initialization failed', start);
  }
  return { status: 'network', session: null };
}

const READ_TIMEOUT_MS = 30_000;
const PAGE_DATA_TIMEOUT_MS = 20_000;
const WRITE_TIMEOUT_MS = 120_000;

/**
 * Longest wait for a same-origin request, or null for none. Requests in flight when iOS suspends the app may never
 * settle. For page data (RSC) a timeout makes Next.js fall back to a normal page load. File uploads are left alone.
 */
function timeoutFor(url: string, init?: RequestInit): number | null {
  const { pathname, searchParams } = new URL(url, window.location.origin);
  if (searchParams.has('_rsc')) return PAGE_DATA_TIMEOUT_MS;
  if (!pathname.startsWith('/api/')) return null;
  if ((init?.method || 'GET').toUpperCase() === 'GET') return READ_TIMEOUT_MS;
  return typeof init?.body === 'string' || init?.body == null ? WRITE_TIMEOUT_MS : null;
}

if (typeof window !== 'undefined' && !(window as any).__sb_patched__) {
  (window as any).__sb_patched__ = true;
  const orig = window.fetch.bind(window);
  const withToken = (init?: RequestInit) => {
    const token = getToken();
    return token
      ? { ...(init || {}), headers: { ...(init?.headers || {}), 'x-sb-token': token } }
      : init;
  };
  window.fetch = async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const sameOrigin = new URL(url, window.location.href).origin === window.location.origin;
    if (!sameOrigin) return orig(input, init);
    const limit = input instanceof Request ? null : timeoutFor(url, init);
    const send = () =>
      limit ? fetchWithTimeout(input, withToken(init), limit, orig) : orig(input, withToken(init));
    const res = await send();
    // Expired access token → renew once, then retry this call with the new token.
    const isApi = url.startsWith('/api/') || url.startsWith(`${window.location.origin}/api/`);
    const body = init?.body;
    const replayable = body == null || typeof body === 'string' || body instanceof URLSearchParams;
    if (res.status === 401 && isApi && replayable && !(input instanceof Request) && getToken()) {
      const ok = await renewSession();
      if (ok) return send();
    }
    return res;
  };
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder.supabase.co';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'placeholder-anon-key';

/**
 * When the token cannot be renewed, supabase-js silently sends the query as an anonymous visitor. Row security then
 * answers "no rows", and the app shows an empty list or an unknown role. With a session stored, fail the query instead:
 * screens show their error / Retry and nothing already on screen is replaced by emptiness.
 */
const signedInFetch: typeof fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('/rest/v1/') && getToken()) {
    const auth = new Headers(init?.headers).get('Authorization');
    if (auth === `Bearer ${SUPABASE_ANON_KEY}`) {
      return Promise.reject(
        new TypeError('Connection problem: the session could not be renewed yet')
      );
    }
  }
  // Only the startup reader owns its retries. Never send the marker to Supabase.
  if (url.includes('/rest/v1/user_profiles')) {
    const headers = new Headers(init?.headers);
    if (headers.has('x-brokly-startup')) {
      headers.delete('x-brokly-startup');
      return fetch(input, { ...init, headers, cache: 'no-store' });
    }
  }
  return resilientFetch(input, init);
};

/** The browser client. @supabase/ssr keeps a single instance per page, so every call returns the same one. */
export function createClient() {
  const client = createBrowserClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { fetch: signedInFetch },
    cookies: {
      getAll: storedCookies,
      setAll(cookiesToSet) {
        if (typeof document === 'undefined') return;
        writeLogin(cookiesToSet);
      },
    },
  });
  pauseRealtimeInBackground(client);
  return client;
}

/** Fired on window when the app comes back after a while, or back online. Screens reload their data on it. */
export const RESUME_EVENT = 'brokly:realtime-resumed';

const AWAY_MS = 60_000;
const OFFLINE_MS = 10_000;

let refreshWanted = false;
/** Tell every screen to reload its data, once the session is known to be good. */
export function requestDataRefresh() {
  refreshWanted = true;
  void checkSession().then((r) => {
    if (r.status === 'ok') flushDataRefresh();
    // Otherwise AuthContext keeps retrying and calls flushDataRefresh() when the session is back.
  });
}
export function flushDataRefresh() {
  if (!refreshWanted) return;
  refreshWanted = false;
  window.dispatchEvent(new Event(RESUME_EVENT));
}

let pauseInstalled = false;
/**
 * A tab left in the background keeps its realtime subscriptions open all day, and the database checks every change
 * against each of them. After 60 s hidden the socket is closed; when the app is shown again it reconnects (the channels
 * rejoin by themselves) and the screens reload.
 *
 * The time away is measured with the clock, not with the timer: iOS suspends timers in the background, so on an iPhone
 * the 60 s timer never fired and the app came back with a dead socket and old data.
 */
function pauseRealtimeInBackground(client: any) {
  if (pauseInstalled || typeof document === 'undefined' || !client?.realtime) return;
  pauseInstalled = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hiddenAt = 0;
  let offlineAt = 0;

  const reconnect = async () => {
    requestDataRefresh();
    try {
      // The old socket may be dead without knowing it. Closing it can hang, so do not wait more than a second.
      await Promise.race([client.realtime.disconnect(), new Promise((r) => setTimeout(r, 1000))]);
      client.realtime.connect();
    } catch {
      /* realtime unavailable: the screens still reload */
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      timer = setTimeout(() => {
        try {
          client.realtime.disconnect();
        } catch {
          /* already closed */
        }
      }, AWAY_MS);
      return;
    }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (away >= AWAY_MS) void reconnect();
  });
  window.addEventListener('offline', () => {
    offlineAt = Date.now();
  });
  window.addEventListener('online', () => {
    const gone = offlineAt ? Date.now() - offlineAt : 0;
    offlineAt = 0;
    if (gone >= OFFLINE_MS && document.visibilityState === 'visible') void reconnect();
  });
}
