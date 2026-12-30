import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { fetchAllRows } from '@/lib/supabase/fetchAllRows';
import { isAdminRole } from '@/lib/roles';

export const dynamic = 'force-dynamic';

import {
  cairoDay,
  dealValue,
  isDeal,
  ownerOf,
  periodQuery,
  reportRange,
} from '@/lib/reportMetrics';
import { verifyCall } from '@/lib/callVerification';

export async function GET(request: Request) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { data: actor } = await supabase
    .from('user_profiles')
    .select('id, role, is_active')
    .eq('id', user.id)
    .maybeSingle();
  if (!actor || actor.is_active === false)
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const isAdmin = isAdminRole(actor.role);

  // Optional from/to date range (YYYY-MM-DD). When absent, behaviour is
  // unchanged: all-time data exactly as before (backwards compatible).
  const url = new URL(request.url);
  const fromParam = url.searchParams.get('from');
  const toParam = url.searchParams.get('to');
  const hasRange = !!fromParam && !!toParam;
  let range;
  try {
    range = reportRange(fromParam, toParam);
  } catch {
    return NextResponse.json({ error: 'Invalid date range' }, { status: 400 });
  }
  const { start: rangeStart, end: rangeEnd } = range;
  const inRange = (iso?: string | null) =>
    !hasRange || (!!iso && Date.parse(iso) >= rangeStart && Date.parse(iso) < rangeEnd);
  const filter = url.searchParams.get('scope');
  const inDateRange = (date: string | null | undefined): boolean =>
    !hasRange || (!!date && date >= fromParam && date <= toParam);

  const [
    leadsRes,
    followUpsRes,
    statusRes,
    callsRes,
    membershipsRes,
    teamsRes,
    expensesRes,
    ratingsRes,
    profilesRes,
  ] = await Promise.all([
    fetchAllRows((a, b) =>
      supabase
        .from('leads')
        .select(
          'crm_status, lead_status, source, property_type, final_price, total_price, created_at, agent, assigned_to, created_by'
        )
        .order('id')
        .range(a, b)
    ),
    fetchAllRows((a, b) =>
      periodQuery(
        supabase.from('follow_ups').select('follow_up_status,created_by,created_at'),
        range
      )
        .order('id')
        .range(a, b)
    ),
    supabase.rpc('report_status_counts', { p_from: fromParam, p_to: toParam }),
    fetchAllRows((a, b) =>
      periodQuery(
        supabase
          .from('call_logs')
          .select('user_id,channel,duration_seconds,outcome,direction,created_at')
          .eq('channel', 'Call'),
        range
      )
        .order('id')
        .range(a, b)
    ),
    supabase.from('team_memberships').select('team_id, user_id, is_leader'),
    supabase.from('teams').select('id, name, leader_id, description'),
    fetchAllRows((a, b) =>
      supabase.from('expenses').select('created_by,amount,expense_date').order('id').range(a, b)
    ),
    supabase.from('team_leader_ratings').select('*'),
    supabase.from('user_profiles').select('id, full_name, email, role, team_id, is_active'),
  ]);

  if (
    [
      leadsRes.error,
      followUpsRes.error,
      statusRes.error,
      callsRes.error,
      membershipsRes.error,
      teamsRes.error,
      expensesRes.error,
      ratingsRes.error,
      profilesRes.error,
    ].some(Boolean)
  ) {
    return NextResponse.json({ error: 'Failed to load report data' }, { status: 500 });
  }

  const memberships = membershipsRes.data || [];
  const allTeams = teamsRes.data || [];
  const ratings = ratingsRes.data || [];
  const profiles = profilesRes.data || [];
  const byId = new Map<string, string>(
    profiles.map((p: any) => [p.id, p.full_name || p.email || 'Unknown'] as [string, string])
  );
  const teamFilter = filter && allTeams.find((t: any) => t.id === filter);
  const allowed = teamFilter
    ? new Set(memberships.filter((m: any) => m.team_id === filter).map((m: any) => m.user_id))
    : null;
  const includes = (uid?: string | null) =>
    !filter || (allowed ? allowed.has(uid) : uid === filter);
  const allLeads = (leadsRes.data || []).filter((l: any) => includes(ownerOf(l)));
  const leads = allLeads.filter((l: any) => inRange(l.created_at));
  const followUps = (followUpsRes.data || []).filter((f: any) => includes(f.created_by));
  // This is the conversion of the selected creation cohort, not closings by event date.
  const customers = leads.filter(isDeal);
  const calls = (callsRes.data || []).filter((c: any) => includes(c.user_id));
  const expenses = (expensesRes.data || []).filter(
    (e: any) => includes(e.created_by) && inDateRange(e.expense_date)
  );

  // Lead status breakdown
  const leadsByStatus: Record<string, number> = {};
  leads.forEach((l: any) => {
    const stage = l.crm_status || l.lead_status || 'Fresh Leads';
    leadsByStatus[stage] = (leadsByStatus[stage] || 0) + 1;
  });

  // Lead source breakdown
  const leadsBySource: Record<string, number> = {};
  leads.forEach((l: any) => {
    if (l.source) leadsBySource[l.source] = (leadsBySource[l.source] || 0) + 1;
  });

  // Property type breakdown
  const leadsByPropertyType: Record<string, number> = {};
  leads.forEach((l: any) => {
    if (l.property_type)
      leadsByPropertyType[l.property_type] = (leadsByPropertyType[l.property_type] || 0) + 1;
  });

  // Follow-up status breakdown
  const followUpsByStatus: Record<string, number> = {};
  followUps.forEach((f: any) => {
    followUpsByStatus[f.follow_up_status] = (followUpsByStatus[f.follow_up_status] || 0) + 1;
  });

  // Monthly leads (last 6 months). Computed from all leads (unfiltered) so the
  // fixed 6-month trend window is not distorted by the selected date range.
  const [year, month] = cairoDay().split('-').map(Number);
  const monthlyLeads: { month: string; leads: number; won: number }[] = [];
  const monthly = new Map<string, { month: string; leads: number; won: number }>();
  for (let i = 5; i >= 0; i--) {
    const date = new Date(Date.UTC(year, month - 1 - i, 1));
    const entry = {
      month: date.toLocaleString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' }),
      leads: 0,
      won: 0,
    };
    monthly.set(date.toISOString().slice(0, 7), entry);
    monthlyLeads.push(entry);
  }
  for (const l of allLeads) {
    if (!l.created_at) continue;
    const m = monthly.get(cairoDay(l.created_at).slice(0, 7));
    if (m) {
      m.leads++;
      if (isDeal(l)) m.won++;
    }
  }
  const agentPerf = new Map<string, { name: string; leads: number; won: number }>();
  for (const l of leads) {
    const uid = ownerOf(l) || '';
    const row = agentPerf.get(uid) || {
      name: byId.get(uid) || l.agent || 'Unassigned',
      leads: 0,
      won: 0,
    };
    row.leads++;
    if (isDeal(l)) row.won++;
    agentPerf.set(uid, row);
  }
  const totalRevenue = customers.reduce((sum: number, c: any) => sum + dealValue(c), 0);
  const conversionRate =
    leads.length > 0 ? ((customers.length / leads.length) * 100).toFixed(1) : '0';

  // ── Calls by employee (RLS-scoped: admins see all, leaders see team, sales see own) ──
  const userNames = Object.fromEntries(byId);
  const callsByEmployee: Record<string, any> = {};
  calls.forEach((c: any) => {
    const uid = c.user_id;
    if (!callsByEmployee[uid]) {
      callsByEmployee[uid] = {
        userId: uid,
        name: userNames[uid] || 'Unknown',
        calls: 0,
        totalDurationSeconds: 0,
        connected: 0,
        noAnswer: 0,
        incoming: 0,
      };
    }
    const e = callsByEmployee[uid];
    e.calls++;
    e.totalDurationSeconds += Number(c.duration_seconds) || 0;
    const category = verifyCall(c).category;
    if (category === 'Successful') e.connected++;
    if (category === 'No Answer') e.noAnswer++;
    if (c.direction === 'incoming') e.incoming++;
  });

  for (const row of statusRes.data || []) {
    const uid = row.user_id;
    if (!uid || !includes(uid)) continue;
    callsByEmployee[uid] ??= {
      userId: uid,
      name: userNames[uid] || 'Unknown',
      calls: 0,
      totalDurationSeconds: 0,
      connected: 0,
      noAnswer: 0,
      incoming: 0,
    };
    callsByEmployee[uid].statusUpdates = Number(row.n);
  }
  for (const row of Object.values(callsByEmployee)) row.statusUpdates ??= 0;

  // ── Team performance & profitability ──────────────────────────────────────
  // Non-admins only see the teams they are allowed to (their own team / the
  // teams they lead). Admin sees all teams.
  let visibleTeams = allTeams;
  if (!isAdmin) {
    const myMemberships = memberships.filter((m: any) => m.user_id === user.id);
    const led = myMemberships.filter((m: any) => m.is_leader).map((m: any) => m.team_id);
    const mine = myMemberships.map((m: any) => m.team_id);
    const allowed = led.length ? led : mine;
    visibleTeams = allTeams.filter((t: any) => allowed.includes(t.id));
  }

  const memberIdsByTeam = new Map<string, string[]>();
  memberships
    .filter((m: any) => visibleTeams.some((t: any) => t.id === m.team_id))
    .forEach((m: any) => {
      if (!memberIdsByTeam.has(m.team_id)) memberIdsByTeam.set(m.team_id, []);
      memberIdsByTeam.get(m.team_id)!.push(m.user_id);
    });

  const teamPerformance = visibleTeams
    .filter(
      (t: any) =>
        !filter || (teamFilter ? t.id === filter : memberIdsByTeam.get(t.id)?.includes(filter))
    )
    .map((t: any) => {
      const memberIds = new Set(memberIdsByTeam.get(t.id) || []);
      let assignedLeads = 0;
      let closedDeals = 0;
      let revenue = 0;
      let callsCount = 0;
      let callSeconds = 0;
      let teamExpenses = 0;

      memberIds.forEach((mid) => {
        const myLeads = leads.filter((l: any) => ownerOf(l) === mid);
        assignedLeads += myLeads.length;
        const won = myLeads.filter(isDeal);
        closedDeals += won.length;
        revenue += won.reduce((s: number, l: any) => s + dealValue(l), 0);
        calls
          .filter((c: any) => c.user_id === mid)
          .forEach((c: any) => {
            callsCount++;
            callSeconds += Number(c.duration_seconds) || 0;
          });
        teamExpenses += expenses
          .filter((e: any) => e.created_by === mid)
          .reduce((s: number, e: any) => s + Number(e.amount || 0), 0);
      });

      const profit = Math.round((revenue - teamExpenses) * 100) / 100;
      const profitMargin = revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : 0;
      const conversionRateTeam =
        assignedLeads > 0 ? Math.round((closedDeals / assignedLeads) * 1000) / 10 : 0;

      // Latest leader rating for this team.
      const ratingRow = ratings
        .filter((r: any) => r.team_id === t.id)
        .sort((a: any, b: any) => +new Date(a.created_at) - +new Date(b.created_at))
        .pop();

      return {
        id: t.id,
        name: t.name,
        leaderId: t.leader_id || null,
        leaderName: '',
        assignedLeads,
        closedDeals,
        totalRevenue: Math.round(revenue * 100) / 100,
        conversionRate: conversionRateTeam,
        calls: callsCount,
        callDurationSeconds: callSeconds,
        expenses: Math.round(teamExpenses * 100) / 100,
        profit,
        profitMargin,
        leaderRating: ratingRow ? Number(ratingRow.rating) : null,
        leaderRatingComment: ratingRow?.comment || '',
        leaderRatingAt: ratingRow?.updated_at || ratingRow?.created_at || null,
      };
    });

  const visibleProfileIds = new Set<string>();
  profiles.forEach((p: any) => {
    if (isAdmin || visibleTeams.some((t: any) => t.id === p.team_id)) visibleProfileIds.add(p.id);
  });
  const terminalStages = new Set([
    'Done Deal',
    'Not Interested',
    'Cancellation',
    'Wrong Number',
    'No Answer',
    'No Answer At All',
    'Closed Number',
    'Low Budget',
    'Data Rotation',
  ]);
  const teamAgentPerformance = profiles
    .filter((p: any) => p.is_active !== false && visibleProfileIds.has(p.id) && includes(p.id))
    .map((p: any) => {
      const mine = leads.filter((l: any) => ownerOf(l) === p.id);
      const stageOf = (l: any) => l.crm_status || l.lead_status || 'Fresh Leads';
      const newCount = mine.filter(
        (l: any) => stageOf(l) === 'Fresh Leads' || stageOf(l) === 'New'
      ).length;
      const pendingCount = mine.filter(
        (l: any) => !terminalStages.has(stageOf(l)) && !['Fresh Leads', 'New'].includes(stageOf(l))
      ).length;
      return {
        id: p.id,
        name: p.full_name || p.email,
        teamId: p.team_id || null,
        teamName: allTeams.find((t: any) => t.id === p.team_id)?.name || 'No team',
        totalLeads: mine.length,
        pending: pendingCount,
        new: newCount,
        calls: calls.filter((c: any) => c.user_id === p.id).length,
      };
    })
    .sort((a, b) => b.totalLeads - a.totalLeads);

  const leadStageByAgent = Array.from(
    leads
      .reduce((groups: Map<string, { stage: string; agent: string; count: number }>, lead: any) => {
        const stage = lead.crm_status || lead.lead_status || 'Fresh Leads';
        const agent = byId.get(ownerOf(lead) || '') || lead.agent || 'Unassigned';
        const key = stage + '::' + (ownerOf(lead) || agent);
        const current = groups.get(key);
        groups.set(key, current || { stage, agent, count: 0 });
        groups.get(key)!.count += 1;
        return groups;
      }, new Map())
      .values()
  ).sort((a, b) => b.count - a.count);

  // Attach leader names.
  const leaderIds = visibleTeams.map((t: any) => t.leader_id).filter(Boolean);
  if (leaderIds.length) {
    const { data: leaders } = await supabase
      .from('user_profiles')
      .select('id, full_name')
      .in('id', leaderIds);
    const nameById = Object.fromEntries((leaders || []).map((p: any) => [p.id, p.full_name]));
    teamPerformance.forEach((tp: any) => {
      tp.leaderName = nameById[tp.leaderId] || '';
    });
  }

  // ── Previous period comparison (for the Overview KPI deltas) ─────────────
  // The previous period is the same number of days immediately before the
  // selected range. Computed server-side; the client only displays it.
  let previousPeriod: {
    from: string;
    to: string;
    totalLeads: number;
    totalCustomers: number;
    totalRevenue: number;
    conversionRate: number;
    leadsChange: number;
    customersChange: number;
    revenueChange: number;
    conversionChange: number;
  } | null = null;

  if (hasRange) {
    const prevFrom = cairoDay(range.previous);
    const prevTo = cairoDay(rangeStart - 1);
    const prevLeads = allLeads.filter(
      (l: any) =>
        Date.parse(l.created_at) >= range.previous && Date.parse(l.created_at) < rangeStart
    );
    const prevCustomers = prevLeads.filter(isDeal);
    const pTotalLeads = prevLeads.length;
    const pTotalCustomers = prevCustomers.length;
    const pTotalRevenue = prevCustomers.reduce((n: number, l: any) => n + dealValue(l), 0);
    const pConversionRate = pTotalLeads > 0 ? (pTotalCustomers / pTotalLeads) * 100 : 0;

    const pct = (cur: number, prevVal: number): number =>
      prevVal === 0 ? (cur === 0 ? 0 : 100) : ((cur - prevVal) / prevVal) * 100;

    previousPeriod = {
      from: prevFrom,
      to: prevTo,
      totalLeads: pTotalLeads,
      totalCustomers: pTotalCustomers,
      totalRevenue: pTotalRevenue,
      conversionRate: pConversionRate,
      leadsChange: pct(leads.length, pTotalLeads),
      customersChange: pct(customers.length, pTotalCustomers),
      revenueChange: pct(totalRevenue, pTotalRevenue),
      conversionChange: pct(Number(conversionRate) || 0, pConversionRate),
    };
  }

  return NextResponse.json({
    totalLeads: leads.length,
    totalCustomers: customers.length,
    totalRevenue,
    conversionRate,
    leadsByStatus,
    leadsBySource,
    leadsByPropertyType,
    followUpsByStatus,
    monthlyLeads,
    scopeOptions: [
      ...profiles.map((p: any) => ({ id: p.id, name: p.full_name || p.email })),
      ...visibleTeams.map((t: any) => ({ id: t.id, name: t.name })),
    ],
    scopeMembers: filter ? [...(allowed || new Set([filter]))] : null,
    agentPerformance: Array.from(agentPerf.values()).map((stats) => ({
      name: stats.name,
      leads: stats.leads,
      won: stats.won,
      rate: stats.leads > 0 ? ((stats.won / stats.leads) * 100).toFixed(1) : '0',
    })),
    teamPerformance,
    teamAgentPerformance,
    leadStageByAgent,
    callsByEmployee: Object.values(callsByEmployee).sort((a: any, b: any) => b.calls - a.calls),
    previousPeriod,
  });
}
