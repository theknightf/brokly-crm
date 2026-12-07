import { createBrowserClient } from '@supabase/ssr';
import { resilientFetch } from '@/lib/resilientFetch';

const PFX = 'sb_';

const canUseCookies = (() => {
  let cache: boolean | null = null;
  return () => {
    if (typeof document === 'undefined') return false;
    if (cache !== null) return cache;
    const k = '__sb_test__';
    try {
      document.cookie = `${k}=1; Path=/; SameSite=None; Secure; Partitioned`;
      cache = document.cookie.includes(k);
      document.cookie = `${k}=; Path=/; Max-Age=0; SameSite=None; Secure`;
    } catch {
      // Cookie access can throw on non-secure contexts or when third-party
      // cookies are blocked (preview iframes, webviews, Safari ITP). Never
      // crash the app at module load — fall back to storage.
      cache = false;
    }
    return cache;
  };
})();

const fromCookies = () =>
  typeof document === 'undefined'
    ? []
    : document.cookie
        .split(';')
        .filter(Boolean)
        .map((c) => {
          const [name, ...parts] = c.trim().split('=');
          return { name: name.trim(), value: decodeURIComponent(parts.join('=')) };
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

const setCookie = (name: string, value: string, options?: any) => {
  try {
    // Only force Secure on HTTPS. Plain HTTP (localhost / LAN WebView) drops
    // Secure cookies silently, breaking session persistence.
    const secure = typeof window !== 'undefined' && window.location.protocol === 'https:';
    let s = `${name}=${encodeURIComponent(value)}; Path=${options?.path || '/'}; SameSite=Lax${secure ? '; Secure' : ''}${secure ? '; Partitioned' : ''}`;
    if (options?.maxAge) s += `; Max-Age=${options.maxAge}`;
    if (options?.domain) s += `; Domain=${options.domain}`;
    if (options?.expires) s += `; Expires=${new Date(options.expires).toUTCString()}`;
    document.cookie = s;
  } catch {
    // Ignore — cookie writes can throw when third-party cookies are blocked.
  }
};

const deleteCookie = (name: string) => {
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
 * The whole stored session, from the same place supabase-js reads it. A long session is split into
 * `-auth-token.0`, `.1` … chunks: join them (sending only the first chunk gave the server a broken session).
 * Only printable ASCII can go in a header; anything else is skipped rather than throwing inside fetch.
 */
const getToken = (): string | null => {
  const auth = (canUseCookies() ? fromCookies() : fromStorage()).filter((c) => /-auth-token(\.\d+)?$/.test(c.name));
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
        const { data, error } = await createClient().auth.getSession(); // refreshes only if expired
        return !error && !!data.session;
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

if (typeof window !== 'undefined' && !(window as any).__sb_patched__) {
  (window as any).__sb_patched__ = true;
  const orig = window.fetch.bind(window);
  const withToken = (init?: RequestInit) => {
    const token = getToken();
    return token ? { ...(init || {}), headers: { ...(init?.headers || {}), 'x-sb-token': token } } : init;
  };
  window.fetch = async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const sameOrigin = url.startsWith('/') || url.startsWith(window.location.origin);
    if (!sameOrigin) return orig(input, init);
    const res = await orig(input, withToken(init));
    // Expired access token → renew once, then retry this call with the new token.
    const isApi = url.startsWith('/api/') || url.startsWith(`${window.location.origin}/api/`);
    const body = init?.body;
    const replayable = body == null || typeof body === 'string' || body instanceof URLSearchParams;
    if (res.status === 401 && isApi && replayable && !(input instanceof Request) && getToken()) {
      const ok = await renewSession();
      if (ok) return orig(input, withToken(init));
    }
    return res;
  };
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder.supabase.co';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'placeholder-anon-key';

export function createClient() {
  const client = createBrowserClient(SUPABASE_URL, SUPABASE_ANON_KEY,
    {
      global: { fetch: resilientFetch },
      cookies: {
        getAll: () => (canUseCookies() ? fromCookies() : fromStorage()),
        setAll(cookiesToSet) {
          if (typeof document === 'undefined') return;
          if (canUseCookies()) {
            cookiesToSet.forEach(({ name, value, options }) =>
              value ? setCookie(name, value, options) : deleteCookie(name)
            );
          } else {
            cookiesToSet.forEach(({ name, value, options }) => {
              try {
                if (value) {
                  localStorage.setItem(`${PFX}${name}`, value);
                } else {
                  localStorage.removeItem(`${PFX}${name}`);
                }
              } catch {
                // localStorage unavailable — fall back to cookie below
              }
              // Keep the backup cookie in step: removed chunks must go too, or a stale cookie lingers and the
              // server keeps reading an old, expired session ("Unauthorized" on every /api call).
              if (value) setCookie(name, value, options);
              else deleteCookie(name);
            });
          }
        },
      },
    }
  );
  pauseRealtimeInBackground(client);
  return client;
}

/** Fired on window when a tab comes back and its realtime connection had been paused. Screens reload on it. */
export const RESUME_EVENT = 'brokly:realtime-resumed';

let pauseInstalled = false;
/**
 * A tab left in the background keeps its realtime subscriptions open all day, and the database checks
 * every change against each of them. After 60 s hidden the socket is closed; when the tab is shown again
 * it reconnects (the channels rejoin by themselves) and RESUME_EVENT tells screens to reload once.
 */
function pauseRealtimeInBackground(client: any) {
  if (pauseInstalled || typeof document === 'undefined' || !client?.realtime) return;
  pauseInstalled = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let paused = false;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          client.realtime.disconnect();
          paused = true;
        } catch {}
      }, 60_000);
      return;
    }
    if (timer) clearTimeout(timer);
    timer = null;
    if (!paused) return;
    paused = false;
    try {
      client.realtime.connect();
    } catch {}
    window.dispatchEvent(new Event(RESUME_EVENT));
  });
}
