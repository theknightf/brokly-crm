import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { appSecret } from './config';

const b64url = (b: Buffer) => b.toString('base64url');

function hmac(data: string): string {
  return b64url(createHmac('sha256', appSecret()).update(data).digest());
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** OAuth `state`: binds the login round trip to one user and one browser (nonce also kept in a cookie). */
export function signState(userId: string): { state: string; nonce: string } {
  const nonce = randomBytes(16).toString('hex');
  const payload = b64url(Buffer.from(JSON.stringify({ u: userId, n: nonce, t: Date.now() })));
  return { state: `${payload}.${hmac(payload)}`, nonce };
}

export function verifyState(state: string | null, nonceCookie: string | undefined, userId: string): boolean {
  if (!state || !nonceCookie) return false;
  const [payload, sig] = state.split('.');
  if (!payload || !sig || !safeEqual(sig, hmac(payload))) return false;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return d.u === userId && d.n === nonceCookie && Date.now() - Number(d.t) < 15 * 60_000;
  } catch {
    return false;
  }
}

/** Meta signs every webhook POST: `X-Hub-Signature-256: sha256=<hex hmac of the raw body>` with the app secret. */
export function verifyWebhookSignature(rawBody: string, header: string | null): boolean {
  if (!header || !appSecret()) return false;
  const expected = `sha256=${createHmac('sha256', appSecret()).update(rawBody).digest('hex')}`;
  return safeEqual(header, expected);
}
