import { hasSessionCookie } from '@/lib/supabase/sessionCookie';
import { NextResponse, type NextRequest } from 'next/server';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder.supabase.co';

function getProjectRef(): string {
  const url = SUPABASE_URL;
  return url.match(/https:\/\/([^.]+)\./)?.[1] ?? '';
}

function injectTokenFromHeader(request: NextRequest): void {
  const token = request.headers.get('x-sb-token');
  if (!token) return;
  const hasCookie = request.cookies.getAll().some((c) => c.name.includes('auth-token'));
  if (hasCookie) return;
  request.cookies.set(`sb-${getProjectRef()}-auth-token`, token);
}

/** Pages depend on who is signed in and name the current build's JS files, so no cache may keep a copy. */
function noStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/**
 * The app opens /sign-up-login?signedout=1 when it has no login left. The server removes the login cookies itself: the
 * page cannot delete a cookie it cannot see, and with that cookie still arriving here the user was sent straight back
 * to the app, which had no login, and so on.
 */
function signedOutPage(request: NextRequest): NextResponse {
  const names = request.cookies
    .getAll()
    .map((c) => c.name)
    .filter((n) => n.startsWith('sb-') && n.includes('auth-token'));
  names.forEach((name) => request.cookies.delete(name));
  const response = noStore(NextResponse.next({ request }));
  const scopes = ['SameSite=Lax', 'SameSite=None; Partitioned', `SameSite=Lax; Domain=${request.nextUrl.hostname}`];
  for (const name of new Set(names)) {
    for (const scope of scopes) {
      response.headers.append('Set-Cookie', `${name}=; Path=/; Max-Age=0; Secure; ${scope}`);
    }
  }
  return response;
}

const PUBLIC_PATHS = ['/sign-up-login', '/auth/callback'];

export async function middleware(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;
  // Not from another site: a link elsewhere must not be able to sign people out.
  const fromOtherSite = request.headers.get('sec-fetch-site') === 'cross-site';
  if (pathname === '/sign-up-login' && searchParams.has('signedout') && !fromOtherSite) return signedOutPage(request);

  injectTokenFromHeader(request);
  const supabaseResponse = NextResponse.next({ request });

  const isPublicPath = PUBLIC_PATHS.some((p) => request.nextUrl.pathname.startsWith(p));

  // Avoid a round-trip to the auth server on every request: only validate the
  // session when a token is actually present (cookie or injected header).
  const hasAuthToken =
    !!request.headers.get('x-sb-token') ||
    request.cookies.getAll().some((c) => c.name.includes('auth-token'));

  // Page gate only: a stored session (even with an expired access token) counts as signed in.
  // The middleware must NOT refresh the token — server-side refreshes racing the browser's own
  // refresh got 409/429 from Supabase and logged people out. The browser renews the token, and
  // every API route still validates the user with getUser().
  const user = hasAuthToken && hasSessionCookie(request.cookies.getAll()) ? { signedIn: true } : null;

  if (!user && !isPublicPath) {
    const url = request.nextUrl.clone();
    url.pathname = '/sign-up-login';
    return noStore(NextResponse.redirect(url));
  }

  if (user && request.nextUrl.pathname.startsWith('/sign-up-login')) {
    const url = request.nextUrl.clone();
    url.pathname = '/';
    return noStore(NextResponse.redirect(url));
  }

  return noStore(supabaseResponse);
}

export const config = {
  matcher: [
    // Exclude next internals, API routes, favicon, and all static assets
    // (images, fonts, icons, PWA manifest, service worker and offline page) from middleware.
    // `offline` without the extension is included because vercel.json's cleanUrls can redirect to it.
    '/((?!_next/static|_next/image|api|favicon.ico|offline(?:\\.html)?$|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff2?|webmanifest|json|js)$).*)',
  ],
};
