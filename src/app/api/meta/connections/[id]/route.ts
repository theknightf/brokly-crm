import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { requireAuth } from '@/lib/auth';
import { isAdminRole } from '@/lib/roles';
import { graph } from '@/lib/meta/graph';
import { adminDb, deleteSecret, notifyAgent, readSecret } from '@/lib/meta/store';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function load(db: any, id: string) {
  if (!UUID_RE.test(id)) return null;
  const { data } = await db.from('connected_pages').select('*').eq('id', id).maybeSingle();
  return data as any | null;
}

/**
 * DELETE /api/meta/connections/:id — disconnect. The owner or an admin may do it.
 * Unsubscribes the page from the app (unless another connection of the same page is still active), then deletes the token.
 */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  const guard = await requireAuth(supabase);
  if (!guard.ok) return guard.response;
  const { id } = await params;
  const db = adminDb();

  const conn = await load(db, id);
  if (!conn) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (conn.user_id !== guard.actor.id && !isAdminRole(guard.actor.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  // Facebook page + its Instagram account share one subscription: only unsubscribe when this was the last active one.
  const { count: stillActive } = await db
    .from('connected_pages')
    .select('id', { count: 'exact', head: true })
    .eq('page_id', conn.page_id)
    .neq('id', conn.id)
    .eq('status', 'active');

  let unsubscribed = true;
  if (!stillActive && conn.status === 'active') {
    try {
      const token = await readSecret(db, conn.token_secret_id);
      if (token) await graph(`${conn.page_id}/subscribed_apps`, { token, method: 'DELETE' });
    } catch {
      unsubscribed = false; // token already revoked, or Meta unreachable: the token is deleted below either way
    }
  }

  await deleteSecret(db, conn.token_secret_id);
  const { error } = await db
    .from('connected_pages')
    .update({ status: 'disconnected', token_secret_id: null, last_error: null, updated_at: new Date().toISOString() })
    .eq('id', conn.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ ok: true, unsubscribed });
}

/** PATCH /api/meta/connections/:id { userId } — admins reassign a connected page to another agent (its leads go to them from now on). */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  const guard = await requireAuth(supabase);
  if (!guard.ok) return guard.response;
  if (!isAdminRole(guard.actor.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { id } = await params;
  const db = adminDb();

  const body = await request.json().catch(() => null);
  const userId = typeof body?.userId === 'string' ? body.userId : '';
  if (!UUID_RE.test(userId)) return NextResponse.json({ error: 'userId is required' }, { status: 400 });

  const conn = await load(db, id);
  if (!conn || conn.status === 'disconnected') return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const { data: target } = await db.from('user_profiles').select('id, full_name, is_active').eq('id', userId).maybeSingle();
  if (!target || target.is_active === false) return NextResponse.json({ error: 'Agent not found or inactive' }, { status: 404 });

  // A page and its Instagram account always belong to the same agent.
  const { error } = await db.from('connected_pages').update({ user_id: userId, updated_at: new Date().toISOString() }).eq('page_id', conn.page_id).neq('status', 'disconnected');
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  if (userId !== conn.user_id) {
    await notifyAgent(db, userId, 'A Facebook / Instagram page was assigned to you', `Leads from "${conn.page_name}" now come to you.`);
    await notifyAgent(db, conn.user_id, 'A Facebook / Instagram page was reassigned', `"${conn.page_name}" is now handled by ${target.full_name}.`);
  }
  return NextResponse.json({ ok: true });
}
