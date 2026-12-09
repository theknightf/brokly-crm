import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { requireAuth } from '@/lib/auth';
import { appId, GRAPH_VERSION, META_SCOPES, metaConfigured, redirectUri } from '@/lib/meta/config';
import { signState } from '@/lib/meta/security';

export const dynamic = 'force-dynamic';

/**
 * GET /api/meta/connect — start "Connect Facebook / Instagram" for the signed-in agent.
 * Redirects to Meta's login dialog. Works as a plain link, so the Flutter app can open it in a web view.
 */
export async function GET(request: Request) {
  const supabase = await createClient();
  const guard = await requireAuth(supabase);
  if (!guard.ok) return guard.response;
  if (!metaConfigured()) {
    return NextResponse.json({ error: 'Meta integration is not configured on the server (META_APP_ID / META_APP_SECRET)' }, { status: 503 });
  }

  const { state, nonce } = signState(guard.actor.id);
  const params = new URLSearchParams({ client_id: appId(), redirect_uri: redirectUri(request), state, response_type: 'code' });
  if (process.env.META_LOGIN_CONFIG_ID) {
    // Facebook Login for Business: permissions come from the login configuration.
    params.set('config_id', process.env.META_LOGIN_CONFIG_ID);
    params.set('override_default_response_type', 'true');
  } else {
    params.set('scope', META_SCOPES.join(','));
  }

  const res = NextResponse.redirect(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${params.toString()}`);
  res.cookies.set('meta_oauth_nonce', nonce, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.VERCEL === '1' || !!process.env.NEXT_PUBLIC_SITE_URL?.startsWith('https'),
    path: '/api/meta',
    maxAge: 15 * 60,
  });
  return res;
}
