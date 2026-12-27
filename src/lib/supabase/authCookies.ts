/**
 * A phone can hold TWO copies of the login cookie under the same name: a plain one (written by the server, or by a
 * browser version without support for `Partitioned`) and a `Partitioned` one (written by earlier versions of the app).
 * Browsers keep those apart, `document.cookie` lists both, and the older one usually comes first. Reading "the first
 * one" meant using an old refresh token, which Supabase rejects, and that ended the login.
 */
import { sessionExpiry } from './sessionCookie';

export type StoredCookie = { name: string; value: string };

const AUTH_COOKIE = /^(.*-auth-token)(?:\.(\d+))?$/;
/** Far above anything real (a session is 2-4 pieces, held at most twice). */
const MAX_COMBINATIONS = 512;

/** `sb-x-auth-token` for both `sb-x-auth-token` and `sb-x-auth-token.1`; null for any other cookie. */
export const authCookieBase = (name: string): string | null => AUTH_COOKIE.exec(name)?.[1] ?? null;

/** Every session that can be put together from these cookies: whole ones, and each mix of same-numbered pieces. */
function candidates(cookies: StoredCookie[], base: string): StoredCookie[][] {
  const found = cookies.filter((c) => c.name === base).map((c) => [c]);
  let mixes: StoredCookie[][] = [[]];
  for (let i = 0; ; i++) {
    const pieces = cookies.filter((c) => c.name === `${base}.${i}`);
    if (!pieces.length || mixes.length * pieces.length > MAX_COMBINATIONS) break;
    mixes = mixes.flatMap((mix) => pieces.map((piece) => [...mix, piece]));
    // An old copy may have more pieces than the new one, so every length counts.
    found.push(...mixes);
  }
  return found;
}

/**
 * The same cookies with one login copy left: the readable session that expires last. Mixed-up pieces do not decode, so
 * they are never picked. `duplicated` is true when anything had to be dropped.
 */
export function newestAuthCookies(cookies: StoredCookie[]): {
  cookies: StoredCookie[];
  duplicated: boolean;
} {
  const bases = new Set(
    cookies.map((c) => authCookieBase(c.name)).filter((b): b is string => b !== null)
  );
  let result = cookies;
  for (const base of bases) {
    const family = cookies.filter((c) => authCookieBase(c.name) === base);
    const hasWhole = family.some((c) => c.name === base);
    const repeated = new Set(family.map((c) => c.name)).size !== family.length;
    if (!repeated && !(hasWhole && family.length > 1)) continue;

    let best: StoredCookie[] | null = null;
    let bestExpiry = -Infinity;
    for (const candidate of candidates(family, base)) {
      const expiry = sessionExpiry(candidate);
      // On a tie the later one wins: browsers list the most recently created cookie last.
      if (expiry !== null && expiry >= bestExpiry) {
        best = candidate;
        bestExpiry = expiry;
      }
    }
    if (best) result = [...result.filter((c) => authCookieBase(c.name) !== base), ...best];
  }
  return { cookies: result, duplicated: result !== cookies };
}
