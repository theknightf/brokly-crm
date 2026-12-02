import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * GET /api/app-version -> { build }. The id of the deployment that is serving right now. The installed app compares it with
 * the build it was loaded from, so a phone that kept the app open for days notices a new version and updates itself.
 */
export async function GET() {
  return NextResponse.json(
    { build: process.env.NEXT_PUBLIC_BUILD_ID || 'dev' },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}
