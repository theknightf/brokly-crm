import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * GET /api/app-version -> { build }. Same answer as /api/version. Kept because phones that still run a build from before
 * that route existed poll this one, and it is how they notice the new version. Do not remove.
 */
export async function GET() {
  return NextResponse.json(
    { build: process.env.NEXT_PUBLIC_BUILD_ID || 'dev' },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}
