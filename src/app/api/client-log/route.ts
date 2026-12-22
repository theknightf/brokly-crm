import { NextResponse, type NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

const MAX_BYTES = 2048;

/** Only these fields, only in these shapes. Everything else is dropped, so free text can never reach the logs. */
const FIELDS: Record<string, RegExp> = {
  build: /^[\w.-]{1,80}$/,
  type: /^[a-z-]{1,40}$/,
  action: /^[a-z-]{1,20}$/,
  route: /^\/[a-z:/-]{0,120}$/,
  sw: /^[a-z-]{1,40}$/,
  ios: /^\d{1,3}\.\d{1,3}$/,
};

/**
 * POST /api/client-log: one line in the server log per app recovery. No sign-in required (a broken app may not have a
 * working session), no database write, no tokens / phones / lead data.
 */
export async function POST(request: NextRequest) {
  const done = new NextResponse(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  const text = await request.text().catch(() => '');
  if (!text || text.length > MAX_BYTES) return done;
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return done;
    body = parsed as Record<string, unknown>;
  } catch {
    return done;
  }
  const entry: Record<string, string | boolean> = {};
  for (const [key, shape] of Object.entries(FIELDS)) {
    const value = body[key];
    if (typeof value === 'string' && shape.test(value)) entry[key] = value;
  }
  if (!entry.type) return done;
  entry.standalone = body.standalone === true;
  entry.online = body.online !== false;
  console.info('[pwa-recovery]', JSON.stringify(entry));
  return done;
}
