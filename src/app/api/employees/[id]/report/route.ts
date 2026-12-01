import { NextResponse } from 'next/server';
import { createClient as createServerClient } from '@/lib/supabase/server';
import { isAdminRole } from '@/lib/roles';
import { cairoBound } from '@/lib/cairoTime';

export const dynamic = 'force-dynamic';

function isSchemaError(msg?: string): boolean {
  if (!msg) return false;
  return /relation .* does not exist|column .* does not exist|syntax error|could not find the table|in the schema cache|does not exist/i.test(
    msg
  );
}

const CALL_TYPES = ['Call', 'Video Call'];

function pad(n: number) {
  return String(n).padStart(2, '0');
}

function defaultRange(): { from: string; to: string } {
  const now = new Date();
  return {
    from: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`,
    to: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(
      new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
    )}`,
  };
}

function durationSeconds(checkInAt?: string | null, checkOutAt?: string | null): number {
  if (!checkInAt || !checkOutAt) return 0;
  const a = new Date(checkInAt).getTime();
  const b = new Date(checkOutAt).getTime();
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return 0;
  return Math.round((b - a) / 1000);
}

function fmtDur(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// GET /api/employees/[id]/report?from=YYYY-MM-DD&to=YYYY-MM-DD
// Admin-only aggregated report for one employee.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const supabase = await createServerClient();
    const {
      data: { user: actorUser },
    } = await supabase.auth.getUser();
    if (!actorUser) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { data: actor } = await supabase
      .from('user_profiles')
      .select('role, is_active')
      .eq('id', actorUser.id)
      .maybeSingle();
    if (!actor || actor.is_active === false || !isAdminRole(actor.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const resolved = await params;
    const employeeId = resolved.id;

    const url = new URL(request.url);
    const { from: fallbackFrom, to: fallbackTo } = defaultRange();
    const fromParam = url.searchParams.get('from') || '';
    const toParam = url.searchParams.get('to') || '';
    const from = /^\d{4}-\d{2}-\d{2}$/.test(fromParam) ? fromParam : fallbackFrom;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(toParam) ? toParam : fallbackTo;
    const startISO = cairoBound(from, false);
    const endISO = cairoBound(to, true);
    const todayStr = new Date().toISOString().slice(0, 10);

    // Calls of the period, ALL of them (up to 5,000): one request is capped at 1,000 rows by the API.
    const fetchCalls = async () => {
      const all: any[] = [];
      for (let off = 0; off < 5000; off += 1000) {
        const { data, error: e } = await supabase
          .from('call_logs')
          .select('*')
          .eq('user_id', employeeId)
          .gte('created_at', startISO)
          .lte('created_at', endISO)
          .order('created_at', { ascending: false })
          .range(off, off + 999);
        if (e) return { data: null, error: e };
        all.push(...((data || []) as any[]));
        if (!data || data.length < 1000) break;
      }
      return { data: all, error: null };
    };

    const [{ data: employee }, attendanceRes, leadsRes, callsRes, followRes, visitsRes, expensesRes, activityRes, dailyRes, eventsRes, auditRes, evalRes] =
      await Promise.all([
        supabase
          .from('user_profiles')
          .select('id, full_name, email, role, phone, is_active, created_at, actions_from_calls')
          .eq('id', employeeId)
          .maybeSingle(),
        supabase
          .from('attendance')
          .select('*')
          .eq('user_id', employeeId)
          .gte('attendance_date', from)
          .lte('attendance_date', to)
          .order('attendance_date', { ascending: false }),
        supabase
          .from('leads')
          .select('*')
          .or(`created_by.eq.${employeeId},assigned_to.eq.${employeeId}`)
          .order('created_at', { ascending: false })
          .limit(500),
        fetchCalls(),
        supabase
          .from('follow_ups')
          .select('*')
          .eq('created_by', employeeId)
          .order('created_at', { ascending: false })
          .limit(500),
        supabase
          .from('site_visits')
          .select('*')
          .eq('user_id', employeeId)
          .lte('check_in_at', endISO)
          .gte('check_in_at', startISO)
          .order('check_in_at', { ascending: false })
          .limit(300),
        supabase.from('expenses').select('*').eq('created_by', employeeId).order('created_at', { ascending: false }).limit(500),
        supabase
          .from('user_actions')
          .select('user_id, action_type, created_at')
          .eq('user_id', employeeId)
          .gte('created_at', startISO)
          .lte('created_at', endISO),
        supabase
          .from('user_daily_activity')
          .select('activity_date, total_active_seconds')
          .eq('user_id', employeeId)
          .gte('activity_date', from)
          .lte('activity_date', to),
        supabase
          .from('site_visit_events')
          .select('*')
          .eq('user_id', employeeId)
          .lte('created_at', endISO)
          .gte('created_at', startISO)
          .order('created_at', { ascending: false })
          .limit(500),
        supabase
          .from('audit_log')
          .select('*')
          .eq('user_id', employeeId)
          .lte('created_at', endISO)
          .gte('created_at', startISO)
          .order('created_at', { ascending: false })
          .limit(500),
        supabase
          .from('evaluations')
          .select('*, evaluator:user_profiles!evaluations_evaluator_id_fkey(full_name)')
          .eq('employee_id', employeeId)
          .gte('date', from)
          .lte('date', to)
          .order('date', { ascending: false }),
      ]);

    if (!employee) return NextResponse.json({ error: 'Employee not found' }, { status: 404 });

    const attendance = (attendanceRes.data || attendanceRes.error ? attendanceRes.data : []) || [];
    const leads = leadsRes.error ? [] : leadsRes.data || [];
    const calls = callsRes.error ? [] : callsRes.data || [];
    const followups = followRes.error ? [] : followRes.data || [];
    const visits = visitsRes.error ? [] : visitsRes.data || [];
    const expenses = expensesRes.error ? [] : expensesRes.data || [];
    const activity = activityRes.error ? [] : activityRes.data || [];
    const daily = dailyRes.error ? [] : dailyRes.data || [];
    const events = eventsRes.error ? [] : eventsRes.data || [];
    const audit = auditRes.error ? [] : auditRes.data || [];
    const evaluations = (evalRes as any)?.data || [];

    const activeSeconds = daily.reduce((s: number, r: any) => s + (r.total_active_seconds || 0), 0);
    let actions = activity.length;

    // Leads he owns now that have no note and no call log (a call log counts as work).
    let unworkedLeads = 0;
    let ownedLeadsTotal = 0;
    try {
      const { data: uw } = await supabase.rpc('employee_unworked_leads', { p_user: employeeId });
      const row = Array.isArray(uw) ? uw[0] : uw;
      unworkedLeads = Number(row?.unworked_leads) || 0;
      ownedLeadsTotal = Number(row?.total_leads) || 0;
    } catch {}

    const myLeads = leads;
    let leadsCreated = myLeads.filter((l: any) => l.created_by === employeeId).length;
    let leadsAssigned = myLeads.filter((l: any) => l.assigned_to === employeeId).length;

    let callsCount = calls.length;
    let whatsappCount = calls.filter((c: any) => c.channel === 'WhatsApp').length;
    let emailCount = calls.filter((c: any) => c.channel === 'Email').length;
    let callOnlyCount = calls.filter((c: any) => CALL_TYPES.includes(c.channel || '')).length;

    let callSeconds = 0;
    calls.forEach((c: any) => (callSeconds += Number(c.duration_seconds) || 0));

    const activeFollowups = followups.filter((f: any) => f.follow_up_status !== 'Cancelled');
    let totalFollowups = activeFollowups.length;
    let completedFollowups = activeFollowups.filter(
      (f: any) => f.follow_up_status === 'Completed' || f.completed_at
    ).length;
    let overdueFollowups = activeFollowups.filter(
      (f: any) =>
        (f.follow_up_status === 'Pending' ||
          f.follow_up_status === 'In Progress' ||
          f.follow_up_status === 'Overdue') &&
        new Date(f.due_date + 'T23:59:59') < new Date(todayStr + 'T00:00:00')
    ).length;

    let overdueLeads = myLeads.filter(
      (l: any) =>
        l.lead_status !== 'Won' &&
        l.lead_status !== 'Lost' &&
        l.follow_up_due &&
        new Date(l.follow_up_due + 'T23:59:59') < new Date(todayStr + 'T00:00:00')
    ).length;

    // ACCURATE numbers. The rows fetched above are capped (500 leads / 500 calls / 500 follow-ups) and `actions` counted every
    // user_actions row, so busy agents showed capped or inflated figures that did not match the leaderboard. The database
    // computes the exact values for the period (same source as the website leaderboard); if it is unavailable we keep the
    // fetched-rows fallback.
    let exactCallSeconds: number | null = null;
    let notesCount = 0;
    let actionsFromCalls = false;
    let statusUpdatesCount = 0;
    let answeredCallsCount = 0;
    try {
      const { data: st, error: stErr } = await supabase.rpc('employee_report_stats', { p_user: employeeId, p_from: from, p_to: to });
      if (!stErr && st && typeof st === 'object') {
        const n = (v: unknown) => Number(v) || 0;
        actions = n((st as any).actions);
        leadsCreated = n((st as any).leads_created);
        leadsAssigned = n((st as any).leads_assigned);
        callsCount = n((st as any).contact_messages);
        callOnlyCount = n((st as any).calls);
        whatsappCount = n((st as any).whatsapp);
        emailCount = n((st as any).emails);
        exactCallSeconds = n((st as any).call_seconds);
        notesCount = n((st as any).notes);
        actionsFromCalls = Boolean((st as any).actions_from_calls);
        statusUpdatesCount = n((st as any).status_updates);
        answeredCallsCount = n((st as any).answered_calls);
        totalFollowups = n((st as any).followups);
        completedFollowups = n((st as any).followups_completed);
        overdueFollowups = n((st as any).followups_overdue);
        overdueLeads = n((st as any).overdue_leads);
      }
    } catch {
      /* keep the fallback numbers */
    }
    if (exactCallSeconds !== null) callSeconds = exactCallSeconds;

    const visitsCompleted = visits.filter((v: any) => v.status === 'completed' || v.check_out_at).length;
    const visitsTotal = visits.filter((v: any) => v.status !== 'cancelled' && v.status !== 'no_show').length;
    const visitsVerified = visits.filter(
      (v: any) => (v.verified || v.within_radius) && v.check_out_at
    ).length;

    const expenseTotal = expenses.reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);

    const workSec = attendance.reduce((s: number, r: any) => s + durationSeconds(r.check_in_time, r.check_out_time), 0);
    const daysWorked = attendance.length;

    // ---- Scoring (0-100) explained ----
    const followupRate = totalFollowups > 0 ? Math.round((completedFollowups / totalFollowups) * 100) : 0;

    const workHoursReq = 40;
    const hoursWorked = workSec / 3600;
    const catAttendance = Math.min(25, Math.round(25 * Math.min(1, hoursWorked / workHoursReq)));
    const catCalls = Math.min(20, Math.min(20, Math.round(callOnlyCount / 10) * 2));
    const catSiteVisits = Math.min(15, Math.min(15, visitsCompleted * 5));
    const catFollowup = Math.min(15, Math.round(0.15 * followupRate));
    const catActivity = Math.min(15, Math.round(15 * Math.min(1, actions / 40)));
    const catContact =
      leadsAssigned > 0 || leadsCreated > 0
        ? Math.min(
            10,
            Math.round(
              10 * Math.min(1, callsCount / Math.max(1, leadsAssigned + leadsCreated))
            )
          )
        : 0;

    const base = catAttendance + catCalls + catSiteVisits + catFollowup + catActivity + catContact;
    const lost: { reason: string; points: number }[] = [];
    let score = base;

    if (overdueFollowups > 0) {
      const pts = Math.min(10, overdueFollowups * 2);
      lost.push({ reason: `${overdueFollowups} overdue follow-up${overdueFollowups > 1 ? 's' : ''}`, points: pts });
      score -= pts;
    }
    if (overdueLeads > 0) {
      const pts = Math.min(10, overdueLeads * 2);
      lost.push({ reason: `${overdueLeads} overdue lead${overdueLeads > 1 ? 's' : ''}`, points: pts });
      score -= pts;
    }
    if (leadsAssigned > 0 && leadsContactedCount(leads, calls) === 0) {
      const pts = 5;
      lost.push({ reason: 'No contact logged for assigned client base', points: pts });
      score -= pts;
    }
    if (hoursWorked < 8) {
      const pts = Math.min(8, Math.round((8 - hoursWorked) * 2));
      lost.push({ reason: 'Low logged attendance this period', points: pts });
      score -= pts;
    }
    score = Math.max(0, Math.min(100, score));

    function leadsContactedCount(ls: any[], cs: any[]): number {
      const em = new Set<string>();
      cs.forEach((c: any) => {
        if (c.entity_type === 'lead' && c.entity_id) em.add(c.entity_id);
      });
      return ls.filter((l: any) => em.has(l.id)).length;
    }

    const gradeFor = (s: number) =>
      s >= 90 ? 'Excellent' : s >= 75 ? 'Good' : s >= 60 ? 'Average' : s >= 40 ? 'Needs Improvement' : 'Critical';

    // Dress code 0-100 for 360 weighting
    const avgDressRating = evaluations.length > 0 ? evaluations.reduce((s: number, e: any) => s + e.dress_code_rating, 0) / evaluations.length : null;
    const dressScore = avgDressRating != null ? Math.round((avgDressRating / 5) * 100) : 0;
    const dressPassRate = evaluations.length > 0 ? Math.round((evaluations.filter((e: any) => e.dress_code_rating >= 3).length / evaluations.length) * 100) : 0;

    const category_scores: Record<string, number> = {
      'Attendance & Work Hours': catAttendance,
      Calls: catCalls,
      'Site Visits': catSiteVisits,
      'Follow-up Rate': catFollowup,
      'Activity Level': catActivity,
      'Client Contact': catContact,
      'Dress Code': dressScore,
    };

    // ---- Timeline (chronological, merged) ----
    const timeline: any[] = [];
    calls.forEach((c: any) =>
      timeline.push({
        at: c.created_at,
        type: 'call',
        label: `${c.channel || 'Call'}${c.outcome ? ` · ${c.outcome}` : ''}`,
        detail: c.contact_name || c.contact_phone || '',
      })
    );
    visits.forEach((v: any) =>
      timeline.push({
        at: v.check_in_at || v.created_at,
        type: 'site_visit',
        label: `Site visit ${v.status || ''}`.trim(),
        detail: v.project_name || v.lead_name || '',
      })
    );
    evaluations.forEach((e: any) =>
      timeline.push({
        at: e.date + 'T12:00:00',
        type: 'evaluation',
        label: `Dress Code ${e.dress_code_rating}/5`,
        detail: e.notes || (e.behavioral_flags || []).join(', '),
      })
    );
    followups.forEach((f: any) =>
      timeline.push({
        at: f.created_at,
        type: 'followup',
        label: `Follow-up · ${f.follow_up_status || ''}`,
        detail: f.title || '',
      })
    );
    events.forEach((e: any) =>
      timeline.push({
        at: e.created_at,
        type: 'event',
        label: e.action || '',
        detail: e.detail || '',
      })
    );
    activity.forEach((a: any) =>
      timeline.push({
        at: a.created_at,
        type: 'action',
        label: 'Activity',
        detail: a.action_type || '',
      })
    );
    timeline.sort((a, b) => (a.at > b.at ? -1 : 1));
    timeline.slice(0, 400);

    return NextResponse.json({
      employee: {
        id: employee.id,
        full_name: employee.full_name || employee.email || 'Employee',
        email: employee.email,
        role: employee.role,
        phone: employee.phone,
        is_active: employee.is_active,
      },
      from,
      to,
      generated_at: new Date().toISOString(),
      summary: {
        days_worked: daysWorked,
        work_hours_seconds: workSec,
        work_hours_label: fmtDur(workSec),
        hours_worked: Math.round(hoursWorked * 100) / 100,
        active_hours_label: fmtDur(activeSeconds),
        actions,
        actions_basis: actionsFromCalls ? 'calls' : 'notes',
        notes: notesCount,
        status_updates: statusUpdatesCount,
        answered_calls: answeredCallsCount,
        leads_created: leadsCreated,
        leads_assigned: leadsAssigned,
        leads_owned_total: ownedLeadsTotal,
        leads_unworked: unworkedLeads,
        calls: callOnlyCount,
        whatsapp: whatsappCount,
        emails: emailCount,
        contact_messages: calls.length,
        call_hours_label: fmtDur(callSeconds),
        followups: totalFollowups,
        followups_completed: completedFollowups,
        followups_overdue: overdueFollowups,
        followup_rate: followupRate,
        overdue_leads: overdueLeads,
        site_visits: visitsTotal,
        site_visits_completed: visitsCompleted,
        site_visits_verified: visitsVerified,
        expenses_total: Math.round(expenseTotal * 100) / 100,
        avg_dress_rating: avgDressRating ? Math.round(avgDressRating * 10) / 10 : null,
        dress_pass_rate: dressPassRate,
        dress_evaluations: evaluations.length,
      },
      score,
      grade: gradeFor(score),
      category_scores,
      lost_points: lost,
      attendance,
      leads,
      calls,
      followups,
      visits,
      expenses,
      evaluations,
      timeline,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : 'Unknown error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
