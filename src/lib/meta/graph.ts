import { GRAPH_BASE } from './config';

export class MetaError extends Error {
  status: number;
  code: number | null;
  subcode: number | null;
  constructor(message: string, status: number, code: number | null, subcode: number | null) {
    super(message);
    this.name = 'MetaError';
    this.status = status;
    this.code = code;
    this.subcode = subcode;
  }
}

/** Graph API errors that mean "this token no longer works": code 190, plus its expired / revoked / invalidated subcodes. */
export function isTokenError(e: unknown): boolean {
  if (!(e instanceof MetaError)) return false;
  if (e.code === 190) return true;
  return e.subcode != null && [458, 459, 460, 463, 464, 467].includes(e.subcode);
}

/** One Graph API call. The access token goes in the Authorization header, never in the URL, so it cannot leak into logs. */
export async function graph<T = any>(
  path: string,
  opts: { token?: string; method?: 'GET' | 'POST' | 'DELETE'; params?: Record<string, string | undefined>; body?: unknown } = {}
): Promise<T> {
  const method = opts.method || 'GET';
  const url = new URL(path.startsWith('http') ? path : `${GRAPH_BASE}/${path.replace(/^\/+/, '')}`);
  for (const [k, v] of Object.entries(opts.params || {})) if (v !== undefined) url.searchParams.set(k, v);

  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }

  const res = await fetch(url.toString(), { method, headers, body, cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) {
    const err = json?.error || {};
    throw new MetaError(String(err.message || `Graph API error ${res.status}`), res.status, err.code ?? null, err.error_subcode ?? null);
  }
  return json as T;
}
