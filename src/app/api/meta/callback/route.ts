import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { requireAuth } from '@/lib/auth';
import { appId, appSecret, redirectUri, siteOrigin } from '@/lib/meta/config';
import { graph } from '@/lib/meta/graph';
import { verifyState } from '@/lib/meta/security';
import { adminDb, deleteSecret, storeSecret } from '@/lib/meta/store';

export const dynamic = 'force-dynamic';

function back(request: Request, params: Record<string, string>) {
  const url = new URL(`${siteOrigin(request)}/settings`);
  url.searchParams.set('tab', 'integrations');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = NextResponse.redirect(url.toString());
  res.cookies.set('meta_oauth_nonce', '', { path: '/api/meta', maxAge: 0 });
  return res;
}

/**
 * GET /api/meta/callback — Meta sends the agent back here with ?code&state.
 * We trade the code for a long-lived user token, keep it encrypted (Vault) for 15 minutes in a session row,
 * and send the agent to the page picker. Page tokens are only stored for the pages they pick.
 */
export async function GET(request: Request) {
  const supabase = await createClient();
  const guard = await requireAuth(supabase);
  if (!guard.ok) return guard.response;

  const url = new URL(request.url);
  if (url.searchParams.get('error')) return back(request, { meta_error: 'cancelled' });

  const cookieHeader = request.headers.get('cookie') || '';
  const nonce = cookieHeader.match(/(?:^|;\s*)meta_oauth_nonce=([^;]+)/)?.[1];
  if (!verifyState(url.searchParams.get('state'), nonce, guard.actor.id)) return back(request, { meta_error: 'state' });

  const code = url.searchParams.get('code');
  if (!code) return back(request, { meta_error: 'cancelled' });

  const db = adminDb();
  try {
    const short = await graph<{ access_token: string }>('oauth/access_token', {
      params: { client_id: appId(), client_secret: appSecret(), redirect_uri: redirectUri(request), code },
    });
    const long = await graph<{ access_token: string }>('oauth/access_token', {
      params: { grant_type: 'fb_exchange_token', client_id: appId(), client_secret: appSecret(), fb_exchange_token: short.access_token },
    });

    // Drop this agent's older unfinished sessions, then keep the new one.
    const { data: old } = await db.from('meta_connect_sessions').select('id, token_secret_id').eq('user_id', guard.actor.id);
    for (const s of old || []) {
      await deleteSecret(db, s.token_secret_id);
      await db.from('meta_connect_sessions').delete().eq('id', s.id);
    }
    const secretId = await storeSecret(db, long.access_token, `meta-user-session:${guard.actor.id}`);
    const { data: session, error } = await db.from('meta_connect_sessions').insert({ user_id: guard.actor.id, token_secret_id: secretId }).select('id').single();
    if (error || !session) {
      await deleteSecret(db, secretId);
      return back(request, { meta_error: 'failed' });
    }
    return back(request, { meta_session: session.id });
  } catch {
    return back(request, { meta_error: 'failed' });
  }
}
