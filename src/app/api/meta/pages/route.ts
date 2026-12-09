import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { requireAuth } from '@/lib/auth';
import { PAGE_FIELDS } from '@/lib/meta/config';
import { graph, isTokenError, MetaError } from '@/lib/meta/graph';
import { adminDb, deleteSecret, readSecret, storeSecret } from '@/lib/meta/store';

export const dynamic = 'force-dynamic';

type Account = { id: string; name: string; access_token: string; instagram_business_account?: { id: string; username?: string } };
type Item = { kind: 'facebook' | 'instagram'; external_id: string; page_id: string; name: string; token: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The agent's session (their long-lived user token in Vault), or null when missing / expired / not theirs. */
async function loadSession(db: any, sessionId: string | null, userId: string) {
  if (!sessionId || !UUID_RE.test(sessionId)) return null;
  const { data } = await db.from('meta_connect_sessions').select('id, user_id, token_secret_id, expires_at').eq('id', sessionId).maybeSingle();
  if (!data || data.user_id !== userId || new Date(data.expires_at).getTime() < Date.now()) return null;
  return data as { id: string; user_id: string; token_secret_id: string };
}

/** Pages the agent manages (with their own page tokens) and the Instagram Business accounts linked to them. */
async function listItems(userToken: string): Promise<Item[]> {
  const res = await graph<{ data: Account[] }>('me/accounts', {
    token: userToken,
    params: { fields: 'id,name,access_token,instagram_business_account{id,username}', limit: '100' },
  });
  const items: Item[] = [];
  for (const p of res.data || []) {
    items.push({ kind: 'facebook', external_id: p.id, page_id: p.id, name: p.name, token: p.access_token });
    const ig = p.instagram_business_account;
    if (ig?.id) items.push({ kind: 'instagram', external_id: ig.id, page_id: p.id, name: ig.username ? `@${ig.username}` : `${p.name} (Instagram)`, token: p.access_token });
  }
  return items;
}

/** GET /api/meta/pages?session=… — what the agent can connect, and what is already taken (and by whom). */
export async function GET(request: Request) {
  const supabase = await createClient();
  const guard = await requireAuth(supabase);
  if (!guard.ok) return guard.response;
  const db = adminDb();

  const session = await loadSession(db, new URL(request.url).searchParams.get('session'), guard.actor.id);
  if (!session) return NextResponse.json({ error: 'This connection attempt expired. Press Connect again.' }, { status: 410 });

  try {
    const userToken = await readSecret(db, session.token_secret_id);
    if (!userToken) return NextResponse.json({ error: 'This connection attempt expired. Press Connect again.' }, { status: 410 });
    const items = await listItems(userToken);

    const { data: taken } = await db
      .from('connected_pages')
      .select('external_id, user_id, status, user_profiles:user_profiles!connected_pages_user_id_fkey(full_name)')
      .in('external_id', items.map((i) => i.external_id))
      .neq('status', 'disconnected');
    const byId = new Map<string, any>((taken || []).map((t: any) => [t.external_id, t]));

    return NextResponse.json({
      items: items.map((i) => {
        const t = byId.get(i.external_id);
        return {
          kind: i.kind,
          external_id: i.external_id,
          page_id: i.page_id,
          name: i.name,
          // 'available' | 'mine' (already connected by you) | 'taken' (another agent; owner shown)
          state: !t ? 'available' : t.user_id === guard.actor.id ? 'mine' : 'taken',
          owner: t && t.user_id !== guard.actor.id ? t.user_profiles?.full_name || 'another agent' : null,
        };
      }),
    });
  } catch (e) {
    if (e instanceof MetaError) return NextResponse.json({ error: `Facebook said: ${e.message}` }, { status: 502 });
    return NextResponse.json({ error: 'Could not load your pages' }, { status: 500 });
  }
}

/** Subscribe the page to this app. A missing `leadgen` permission must not block comments / messages. */
async function subscribePage(pageId: string, pageToken: string): Promise<string[]> {
  const fields = [...PAGE_FIELDS] as string[];
  try {
    await graph(`${pageId}/subscribed_apps`, { token: pageToken, method: 'POST', params: { subscribed_fields: fields.join(',') } });
    return fields;
  } catch (e) {
    if (isTokenError(e) || !fields.includes('leadgen')) throw e;
    const without = fields.filter((f) => f !== 'leadgen');
    await graph(`${pageId}/subscribed_apps`, { token: pageToken, method: 'POST', params: { subscribed_fields: without.join(',') } });
    return without;
  }
}

/**
 * POST /api/meta/pages { session, ids: [external ids] } — connect the pages / Instagram accounts the agent picked.
 * Each one: not already owned by another agent, page subscribed to the app, page token stored encrypted.
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const guard = await requireAuth(supabase);
  if (!guard.ok) return guard.response;
  const db = adminDb();

  const body = await request.json().catch(() => null);
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.map(String).slice(0, 50) : [];
  if (!ids.length) return NextResponse.json({ error: 'Pick at least one page' }, { status: 400 });

  const session = await loadSession(db, body?.session ?? null, guard.actor.id);
  if (!session) return NextResponse.json({ error: 'This connection attempt expired. Press Connect again.' }, { status: 410 });
  const userToken = await readSecret(db, session.token_secret_id);
  if (!userToken) return NextResponse.json({ error: 'This connection attempt expired. Press Connect again.' }, { status: 410 });

  let items: Item[];
  try {
    items = await listItems(userToken);
  } catch (e) {
    return NextResponse.json({ error: e instanceof MetaError ? `Facebook said: ${e.message}` : 'Could not load your pages' }, { status: 502 });
  }

  const results: { external_id: string; ok: boolean; error?: string; owner?: string }[] = [];
  const subscribedPages = new Map<string, string[]>();

  for (const id of ids) {
    const item = items.find((i) => i.external_id === id);
    if (!item) {
      results.push({ external_id: id, ok: false, error: 'You do not manage this page' });
      continue;
    }
    try {
      const { data: existing } = await db
        .from('connected_pages')
        .select('id, user_id, status, token_secret_id, user_profiles:user_profiles!connected_pages_user_id_fkey(full_name)')
        .eq('external_id', id)
        .maybeSingle();
      if (existing && existing.status !== 'disconnected' && existing.user_id !== guard.actor.id) {
        results.push({ external_id: id, ok: false, error: 'Already connected by another agent', owner: existing.user_profiles?.full_name || 'another agent' });
        continue;
      }

      // One subscription per Facebook page covers the page and its linked Instagram account.
      let fields = subscribedPages.get(item.page_id);
      if (!fields) {
        fields = await subscribePage(item.page_id, item.token);
        subscribedPages.set(item.page_id, fields);
      }

      const secretId = await storeSecret(db, item.token, `meta-page:${item.external_id}`);
      const row = {
        user_id: guard.actor.id,
        platform: item.kind,
        external_id: item.external_id,
        page_id: item.page_id,
        page_name: item.name,
        token_secret_id: secretId,
        subscribed_fields: fields,
        status: 'active',
        last_error: null,
        connected_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      const { error } = existing ? await db.from('connected_pages').update(row).eq('id', existing.id) : await db.from('connected_pages').insert(row);
      if (error) {
        await deleteSecret(db, secretId);
        throw new Error(error.message);
      }
      if (existing?.token_secret_id) await deleteSecret(db, existing.token_secret_id);
      results.push({ external_id: id, ok: true });
    } catch (e) {
      results.push({ external_id: id, ok: false, error: e instanceof MetaError ? `Facebook said: ${e.message}` : e instanceof Error ? e.message : 'Failed' });
    }
  }

  // The user token is no longer needed once every pick went through. If something failed (e.g. a page owned by
  // another agent) the session stays until it expires, so the agent can adjust the picks without logging in again.
  if (results.every((r) => r.ok)) {
    await deleteSecret(db, session.token_secret_id);
    await db.from('meta_connect_sessions').delete().eq('id', session.id);
  }

  return NextResponse.json({ results });
}
