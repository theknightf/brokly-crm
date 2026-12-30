import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createClient as createServerClient } from '@/lib/supabase/server';
import { isAdminRole } from '@/lib/roles';

export const dynamic = 'force-dynamic';

function getSupabaseService() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

function rowToFollowUp(row: any) {
  return {
    id: row.id,
    title: row.title,
    contactName: row.contact_name,
    contactType: row.contact_type,
    contactPhone: row.contact_phone,
    contactEmail: row.contact_email,
    type: row.follow_up_type,
    status: row.follow_up_status,
    priority: row.priority,
    dueDate: row.due_date,
    dueTime: row.due_time,
    agent: row.agent,
    agentInitials: row.agent_initials,
    notes: row.notes,
    propertyInterest: row.property_interest,
    relationshipStatus: row.relationship_status,
    completedAt: row.completed_at,
    createdAt: row.created_at?.split('T')[0] || row.created_at,
    leadId: row.lead_id || '',
  };
}

/**
 * GET /api/follow-ups — list all follow-ups (any signed-in member).
 *
 * Why this route exists: the Follow-ups page previously read the
 * `follow_ups` table straight from the browser, so any RLS hiccup, missing
 * migration, or network failure collapsed silently to `[]` and the page
 * looked blank with no error. This endpoint runs service-side
 * (service-role, RLS-proof) and returns the canonical contract
 * `{ followUps, count }` — the same shape as
 * GET /api/workspace/follow-ups — with deliberately NO default filters
 * (no user_id / status / date constraint), so valid rows are never excluded.
 * Related data needs no join: every field the UI renders (contact, agent,
 * property, notes) is denormalized on the row; `leadId` is only used to
 * deep-link to the lead.
 */
export async function GET(req: Request) {
  const serverClient = await createServerClient();
  const {
    data: { user },
  } = await serverClient.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const query = new URL(req.url).searchParams;
    const page = async (tab: string, limit: number) => {
      const p = Object.fromEntries(['agent','team','stage','type','priority','from','to','sort','q'].map(k => [k, query.get(k) || '']));
      const {data,error} = await serverClient.rpc('follow_up_page', {p: {...p, tab, limit, offset: Math.max(0, Number.parseInt(query.get('offset') || '0',10) || 0)}});
      if (error || !data?.counts) throw new Error('Could not load follow-up metrics');
      return {...data,counts:{...data.counts,dueToday:data.counts.today}};
    };
    if (query.has('tab') || query.has('counts')) {
      const tab = query.get('tab') || 'open';
      if (!['overdue','today','upcoming','done','open'].includes(tab)) return NextResponse.json({error:'Invalid tab'}, {status:400});
      const result = await page(tab, query.has('counts') ? 0 : Math.min(1000,Math.max(1,Number.parseInt(query.get('limit') || '500',10) || 500)));
      return NextResponse.json(result, {headers:{'Cache-Control':'private, no-store'}});
    }
    const db: any = getSupabaseService();
    let profileRole: string | null = null;
    try {
      const { data: p } = await serverClient.from('user_profiles').select('role').eq('id', user.id).maybeSingle();
      profileRole = (p as any)?.role || null;
    } catch {}

    const isAdmin = isAdminRole(profileRole as any);
    const isTeamLeader = !isAdmin && (profileRole === 'team_leader' || profileRole === 'Team Lead' || profileRole === 'manager');

    // Whose follow-ups this person may see: everything for admins, their own for agents, their team's for team leaders.
    let ownerIds: string[] = [user.id];
    if (isTeamLeader) {
      try {
        const { data: teams } = await db.from('teams').select('id').eq('leader_id', user.id);
        const teamIds = (teams || []).map((t: any) => t.id);
        if (teamIds.length > 0) {
          const { data: members } = await db.from('team_memberships').select('user_id').in('team_id', teamIds);
          if (members && members.length > 0) {
            ownerIds = Array.from(new Set([user.id, ...members.map((m: any) => m.user_id)]));
          }
        }
      } catch {}
    }

    // ONE database call does the scoping, the lead / owner / last-call joins and the "live" rules (see the SQL function).
    // This used to read every row and then query the leads 100 at a time, one request after another (about 120 round
    // trips for the owner), which is why the page lagged.
    const params = new URL(req.url).searchParams;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });

    // Default: up to 1000 overdue (leads with no action/call first, then the newest) + everything due up to
    // 7 days ahead + 100 latest completed.
    // ?all=1 → every open follow-up (the old behaviour; ~13k rows / 8 MB for admins).
    const all = params.get('all') === '1';
    // ?overdue=N → how many overdue rows to ship ("Load 1000 more" raises it 1000 at a time).
    const overdueLimit = Math.min(Math.max(parseInt(params.get('overdue') || '', 10) || 1000, 1000), 50000);
    const to = new Date(`${today}T00:00:00Z`);
    to.setUTCDate(to.getUTCDate() + 7);
    const rpcArgs = all
      ? { p_is_admin: isAdmin, p_owner_ids: ownerIds, p_done_limit: 400 }
      : {
          p_is_admin: isAdmin,
          p_owner_ids: ownerIds,
          p_done_limit: 100,
          p_to: to.toISOString().slice(0, 10),
          p_overdue_limit: overdueLimit,
          p_today: today,
        };
    const [{ data, error }, countsRes] = await Promise.all([
      db.rpc('follow_ups_feed', rpcArgs),
      page('open', 0),
    ]);
    if (error) {
      // Same convention as /api/workspace/follow-ups: HTTP 200 with an empty list + error text, so the UI shows the message.
      return NextResponse.json({ followUps: [], count: 0, error: error.message }, { status: 200 });
    }
    const rows = Array.isArray(data) ? data : [];
    // Every overdue follow-up this person has, so the page knows whether another batch is waiting.
    const overdueTotal = countsRes.counts.overdue;
    return NextResponse.json({ followUps: rows, count: rows.length, counts: countsRes.counts, partial: !all, overdueLimit, overdueTotal });
  } catch (e: any) {
    return NextResponse.json({ followUps: [], count: 0, error: e?.message || 'Failed to load follow-ups' }, { status: 500 });
  }
}

/**
 * POST /api/follow-ups — create a follow-up (any signed-in member).
 *
 * Why this route exists: browser inserts hit follow_ups RLS + the
 * uq_follow_ups_lead_id unique constraint directly, and any failure was
 * swallowed by the UI's optimistic fallback — the item appeared locally then
 * vanished on reload ("does not show up"). This endpoint runs service-side:
 *   - validates required fields (title, contactName, dueDate, dueTime)
 *   - upserts on lead_id when the follow-up is linked to a lead, so a second
 *     reminder for the same lead updates the row instead of 409-ing
 *   - returns the saved row, so the UI only renders confirmed records
 */
export async function POST(request: Request) {
  const serverClient = await createServerClient();
  const {
    data: { user },
  } = await serverClient.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
  }

  const title = String(body.title || '').trim();
  const contactName = String(body.contactName || '').trim();
  const dueDate = String(body.dueDate || '').trim();
  const dueTime = String(body.dueTime || '').trim();
  if (!title) return NextResponse.json({ error: 'Title is required' }, { status: 400 });
  if (!contactName) return NextResponse.json({ error: 'Contact name is required' }, { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    return NextResponse.json({ error: 'Valid dueDate (YYYY-MM-DD) is required' }, { status: 400 });
  }
  if (!/^\d{1,2}:\d{2}$/.test(dueTime)) {
    return NextResponse.json({ error: 'Valid dueTime (HH:MM) is required' }, { status: 400 });
  }

  const now = new Date().toISOString();
  const status = String(body.status || 'Pending');
  const row: any = {
    title,
    contact_name: contactName,
    contact_type: body.contactType || 'Lead',
    contact_phone: body.contactPhone || '',
    contact_email: body.contactEmail || '',
    follow_up_type: body.type || 'Call',
    follow_up_status: status,
    priority: body.priority || 'Medium',
    due_date: dueDate,
    due_time: dueTime,
    agent: body.agent || '',
    agent_initials: body.agentInitials || '',
    notes: body.notes || '',
    property_interest: body.propertyInterest || '',
    relationship_status: body.relationshipStatus || 'New',
    completed_at: status === 'Completed' ? now : null,
    created_by: user.id,
    updated_at: now,
  };
  const leadId = String(body.leadId || '').trim();
  if (leadId) {
    const {data:lead,error}=await serverClient.from('leads').select('id').eq('id',leadId).maybeSingle();
    if(error || !lead) return NextResponse.json({error:'Lead unavailable'}, {status:403});
    row.lead_id=leadId;
  }

  try {
    const db: any = getSupabaseService();
    let saved: any;
    if (leadId) {
      // One reminder row per lead: refresh the existing one instead of
      // violating uq_follow_ups_lead_id (which previously failed silently).
      const { data, error } = await db
        .from('follow_ups')
        .upsert(row, { onConflict: 'lead_id' })
        .select()
        .single();
      if (error) throw new Error(error.message);
      saved = data;
      // Re-open a completed/cancelled row when it is explicitly re-followed.
      if (saved && ['Completed', 'Cancelled'].includes(saved.follow_up_status) && status === 'Pending') {
        const { data: reopened } = await db
          .from('follow_ups')
          .update({ follow_up_status: 'Pending', updated_at: now })
          .eq('id', saved.id)
          .select()
          .single();
        if (reopened) saved = reopened;
      }

      // Synchronize lead table: update follow_up_due and mark action_taken
      try {
        await db
          .from('leads')
          .update({
            follow_up_due: ['Completed','Cancelled'].includes(status) ? null : dueDate,
            last_action_at: now,
            last_action_by: user.id,
            last_activity_at: now,
            // Scheduling a follow-up is an action: the lead leaves Today/Late and follows this date.
            // (This route writes with the service key, so the DB trigger cannot see the user.)
            last_real_action_at: now,
          })
          .eq('id', leadId);
      } catch {}
    } else {
      const { data, error } = await db.from('follow_ups').insert(row).select().single();
      if (error) throw new Error(error.message);
      saved = data;
    }
    return NextResponse.json({ followUp: rowToFollowUp(saved) }, { status: 201 });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Failed to create follow-up' }, { status: 500 });
  }
}
