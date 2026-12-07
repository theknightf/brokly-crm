import { createServerClient } from '@supabase/ssr';
import { cookies, headers } from 'next/headers';
import { hasExpiredSession, sessionExpiry } from './sessionCookie';

/** True when the app is served over HTTPS (Vercel prod or explicit https site url). */
function isSecureApp(): boolean {
  if (process.env.VERCEL === '1') return true;
  return !!process.env.NEXT_PUBLIC_SITE_URL?.startsWith('https');
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder.supabase.co';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'placeholder-anon-key';

function getProjectRef(): string {
  const url = SUPABASE_URL;
  return url.match(/https:\/\/([^.]+)\./)?.[1] ?? '';
}

export async function createClient() {
  const cookieStore = await cookies();

  // In contexts where cookies are blocked (in-app webviews, Safari ITP,
  // preview iframes) the client falls back to localStorage and sends the
  // session token via the `x-sb-token` header on every same-origin fetch.
  // The middleware already injects this for page routes, but API routes are
  // excluded from the middleware matcher — mirror that here so server-side
  // fetches (reports, admin, etc.) still authenticate in those contexts.
  //
  // The header also wins over the cookie when it holds a NEWER session: a phone that keeps its session in
  // localStorage could be left with a stale backup cookie, and the server read that expired cookie instead
  // of the fresh header, so every /api call answered 401 while the app itself looked signed in.
  const isAuthCookie = (name: string) => /-auth-token(\.\d+)?$/.test(name);
  const headerToken = (await headers()).get('x-sb-token');
  const cookieList = cookieStore.getAll();
  let baseCookies = cookieList;
  if (headerToken) {
    const headerSession = [{ name: `sb-${getProjectRef()}-auth-token`, value: headerToken }];
    const headerExp = sessionExpiry(headerSession);
    const cookieExp = sessionExpiry(cookieList);
    const hasAuthCookie = cookieList.some((c) => isAuthCookie(c.name));
    if (!hasAuthCookie || (headerExp !== null && (cookieExp === null || headerExp > cookieExp))) {
      baseCookies = [...cookieList.filter((c) => !isAuthCookie(c.name)), ...headerSession];
    }
  }

  // Never refresh the session on the server: concurrent server refreshes of the same refresh token
  // get 409 / 429 from Supabase and log the user out. With an expired access token the request is
  // treated as signed-out (401); the browser renews the token once and retries (see client.ts).
  const expired = hasExpiredSession(baseCookies);

  return createServerClient(SUPABASE_URL, SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          if (expired) return baseCookies.filter((c) => !isAuthCookie(c.name));
          return baseCookies;
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, {
                ...options,
                // Only mark auth cookies Secure when served over HTTPS. On plain
                // HTTP (localhost dev, LAN WebView builds) Secure cookies are
                // silently dropped, which breaks session persistence and shows
                // up as repeated auth failures ("Failed to fetch").
                secure: isSecureApp() ? true : false,
                sameSite: 'lax',
              })
            );
          } catch {
            // Server Component read-only context — expected
          }
        },
      },
    }
  );
}
