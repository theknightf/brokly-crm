import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { requireAuth } from '@/lib/auth';
import { isAdminRole } from '@/lib/roles';
import { adminDb } from '@/lib/meta/store';

export const dynamic = 'force-dynamic';

/**
 * GET /api/meta/connections            — the signed-in agent's own connections.
 * GET /api/meta/connections?scope=all  — admins: every agent's connections, with owner, last event and lead count.
 * Reads go through the caller's own session, so the RLS rule (own rows, admins all) is what limits the result.
 */
export async function GET(request: Request) {
  const supabase = await createClient();
  const guard = await requireAuth(supabase);
  if (!guard.ok) return guard.response;

  const all = new URL(request.url).searchParams.get('scope') === 'all';
  if (all && !isAdminRole(guard.actor.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  let query = supabase
    .from('connected_pages')
    .select('id, user_id, platform, external_id, page_id, page_name, status, last_error, subscribed_fields, connected_at, last_event_at')
    .neq('status', 'disconnected')
    .order('connected_at', { ascending: false });
  if (!all) query = query.eq('user_id', guard.actor.id);
  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const rows = data || [];

  // Owner names and lead counts come from tables the caller may not read directly; only for rows RLS already returned.
  const db = adminDb();
  const owners = new Map<string, string>();
  if (all && rows.length) {
    const { data: users } = await db.from('user_profiles').select('id, full_name').in('id', Array.from(new Set(rows.map((r: any) => r.user_id))));
    for (const u of users || []) owners.set(u.id, u.full_name);
  }
  const counts = new Map<string, number>();
  if (rows.length) {
    const { data: ev } = await db.from('meta_lead_events').select('connected_page_id').eq('outcome', 'created').in('connected_page_id', rows.map((r: any) => r.id));
    for (const e of ev || []) counts.set(e.connected_page_id, (counts.get(e.connected_page_id) || 0) + 1);
  }

  return NextResponse.json({
    connections: rows.map((r: any) => ({ ...r, owner: owners.get(r.user_id) || null, leads: counts.get(r.id) || 0 })),
  });
}
