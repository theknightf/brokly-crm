import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/** GET /api/version -> { build }: the build that is live right now. Open apps compare it with the build they run. */
export async function GET() {
  return NextResponse.json(
    { build: process.env.NEXT_PUBLIC_BUILD_ID || 'dev' },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}
