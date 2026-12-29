/**
 * fetch with a hard timeout and retry-with-backoff for transient failures.
 *
 * Used as the Supabase client's global fetch so every call gets a timeout instead of hanging. An iPhone that suspends the
 * app mid-request can leave that request pending forever, and one stuck request is enough to freeze a screen.
 *  - reads: 12 s, up to 2 retries (400 ms, 1200 ms) on network errors / 502-504;
 *  - writes: 45 s, never retried (retrying a write could duplicate it);
 *  - token refresh: 10 s per try. auth-js retries it itself, and Supabase accepts the same refresh token again when the
 *    answer was lost, so giving up early is safe;
 *  - other auth calls: 20 s. Storage uploads and realtime: untouched.
 */
import { deadline, record } from './pwa/startup';

const READ_TIMEOUT_MS = 12_000;
const WRITE_TIMEOUT_MS = 45_000;
const REFRESH_TIMEOUT_MS = 10_000;
const AUTH_TIMEOUT_MS = 20_000;
const RETRY_DELAYS_MS = [400, 1200];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  ms: number,
  doFetch: typeof fetch = fetch
): Promise<Response> {
  const controller = new AbortController();
  const caller = init?.signal;
  const onCallerAbort = () => controller.abort(caller?.reason);
  if (caller) {
    if (caller.aborted) onCallerAbort();
    else caller.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await doFetch(input, { ...init, signal: controller.signal });
  } finally {
    // Headers have arrived (or it failed). The caller's own signal stays connected so a streamed body can be cancelled.
    clearTimeout(timer);
  }
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : (input as Request).url;
}

function methodOf(input: RequestInfo | URL, init?: RequestInit): string {
  return (
    init?.method ||
    (typeof input === 'object' && 'method' in input ? (input as Request).method : 'GET') ||
    'GET'
  ).toUpperCase();
}

export async function resilientFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const url = urlOf(input);
  if (url.includes('/auth/v1/')) {
    if (!url.includes('grant_type=refresh_token'))
      return fetchWithTimeout(input, init, AUTH_TIMEOUT_MS);
    const start = Date.now();
    // auth-js consumes JSON after fetch resolves. A stalled body must not hold
    // its session lock forever, and a proxy's HTML must not revoke the login.
    const res = await deadline(async (signal) => {
      const response = await fetch(input, { ...init, cache: 'no-store', signal });
      const body = await response.text();
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        /* classified below */
      }
      if (!parsed || (response.ok && (!parsed.access_token || !parsed.refresh_token))) {
        record('/auth/v1/token', 'invalid response', start, response.status);
        throw new TypeError('Invalid refresh response');
      }
      return new Response(body, { status: response.status, headers: response.headers });
    }, REFRESH_TIMEOUT_MS).catch((error) => {
      if (error?.message !== 'Invalid refresh response') record('/auth/v1/token', 'network', start);
      throw error;
    });
    if (!res) {
      record('/auth/v1/token', 'timeout', start);
      throw new TypeError('Refresh timeout');
    }
    record('/auth/v1/token', res.ok ? 'received' : 'refresh failed', start, res.status);
    // "Too many requests" / "server busy" is not "your session is invalid", but auth-js would delete the session for it.
    // Reported as a network error it is retried and the user stays signed in.
    if (res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500) {
      throw new TypeError(`Auth server is busy (${res.status})`);
    }
    return res;
  }
  if (!url.includes('/rest/v1/')) return fetch(input, init);

  const method = methodOf(input, init);
  // RPCs are POST but the ones this app calls are read-only counts/aggregates; plain POSTs are writes.
  const idempotent =
    method === 'GET' || method === 'HEAD' || (method === 'POST' && url.includes('/rest/v1/rpc/'));
  if (!idempotent) return fetchWithTimeout(input, init, WRITE_TIMEOUT_MS);

  for (let attempt = 0; ; attempt++) {
    const last = attempt >= RETRY_DELAYS_MS.length;
    try {
      const res = await fetchWithTimeout(input, init, READ_TIMEOUT_MS);
      if (last || ![502, 503, 504].includes(res.status)) return res;
    } catch (err) {
      // The caller itself cancelled (navigation, unmount): never retry that.
      if (last || init?.signal?.aborted) throw err;
    }
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
}
