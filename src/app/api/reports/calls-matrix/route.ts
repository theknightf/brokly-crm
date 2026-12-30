import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { fetchAllRows } from '@/lib/supabase/fetchAllRows';
import { ALL_STATUSES } from '@/lib/ui';

export const dynamic = 'force-dynamic';

import { activityMatches, ownerOf, periodQuery, reportRange } from '@/lib/reportMetrics';
import { verifyCall } from '@/lib/callVerification';

export async function GET(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const url = new URL(request.url);
  const fromParam = url.searchParams.get('from');
  const toParam = url.searchParams.get('to');
  const agentParam = url.searchParams.get('agent'); // user id
  const teamParam = url.searchParams.get('team');
  const teamLeaderParam = url.searchParams.get('teamLeader');
  const projectParam = url.searchParams.get('project');
  const campaignParam = url.searchParams.get('campaign');
  const sourceParam = url.searchParams.get('source');
  const stageParam = url.searchParams.get('stage');

  let range;
  try {
    range = reportRange(fromParam, toParam);
  } catch {
    return NextResponse.json({ error: 'Invalid date range' }, { status: 400 });
  }

  // Fetch leads with all filter-relevant columns + profiles/teams for team derivation
  const [leadsRes, profilesRes, teamsRes, membershipsRes, callsRes, activityRes] =
    await Promise.all([
      fetchAllRows((a, b) =>
        supabase
          .from('leads')
          .select(
            'id, crm_status, lead_status, source, project, team, created_at, assigned_to, created_by'
          )
          .order('id')
          .range(a, b)
      ),
      supabase.from('user_profiles').select('id, full_name, email, team_id'),
      supabase.from('teams').select('id, name, leader_id'),
      supabase.from('team_memberships').select('team_id, user_id, is_leader'),
      fetchAllRows((a, b) =>
        periodQuery(
          supabase
            .from('call_logs')
            .select(
              'user_id,entity_id,entity_type,lead_id,lead_stage,channel,direction,duration_seconds,outcome,created_at'
            ),
          range
        )
          .order('id')
          .range(a, b)
      ),
      supabase.rpc('report_activity_hours', {
        p_from: fromParam,
        p_to: toParam,
        p_project: projectParam || null,
        p_campaign: campaignParam || null,
        p_source: sourceParam || null,
        p_stage: stageParam || null,
      }),
    ]);

  if (
    leadsRes.error ||
    profilesRes.error ||
    teamsRes.error ||
    membershipsRes.error ||
    callsRes.error ||
    activityRes.error
  ) {
    const msg =
      leadsRes.error?.message ||
      profilesRes.error?.message ||
      teamsRes.error?.message ||
      membershipsRes.error?.message ||
      callsRes.error?.message ||
      activityRes.error?.message ||
      'Failed to load calls matrix';
    return NextResponse.json({ error: msg }, { status: 500 });
  }

  let leads = (leadsRes.data || []) as any[];
  const profiles = (profilesRes.data || []) as any[];
  const teams = (teamsRes.data || []) as any[];
  const memberships = (membershipsRes.data || []) as any[];
  const allCalls = (callsRes.data || []) as any[];
  const allActivity = (activityRes.data || []) as any[];

  const teamIds = new Set(teams.filter((t) => t.leader_id === teamLeaderParam).map((t) => t.id));
  for (const m of memberships)
    if (m.user_id === teamLeaderParam && m.is_leader) teamIds.add(m.team_id);
  const matchesAgent = (uid: string | null) => {
    if (agentParam && uid !== agentParam) return false;
    if (!teamParam && !teamLeaderParam) return true;
    const ids = memberships.filter((m) => m.user_id === uid).map((m) => m.team_id);
    if (!ids.length) ids.push(profiles.find((p) => p.id === uid)?.team_id);
    return ids.some(
      (id) => (!teamParam || id === teamParam) && (!teamLeaderParam || teamIds.has(id))
    );
  };
  const dimensions = leads.filter(
    (l) =>
      (!projectParam || l.project === projectParam) &&
      (!campaignParam || l.source === campaignParam || l.team === campaignParam) &&
      (!sourceParam || l.source === sourceParam)
  );
  const allowedLeadIds =
    projectParam || campaignParam || sourceParam
      ? new Set<string>(dimensions.map((l) => l.id))
      : null;
  const stageFilteredLeads = dimensions.filter(
    (l) =>
      matchesAgent(ownerOf(l)) &&
      Date.parse(l.created_at) >= range.start &&
      Date.parse(l.created_at) < range.end &&
      (!stageParam || (l.crm_status || l.lead_status || 'Fresh Leads') === stageParam)
  );
  // Calls belong to their actor even if the lead was created earlier or subsequently reassigned.
  const scopedCalls = allCalls.filter(
    (c) =>
      matchesAgent(c.user_id) &&
      activityMatches(c, allowedLeadIds) &&
      (!stageParam || c.lead_stage === stageParam)
  );
  const scopedActivity = allActivity.filter((a) => matchesAgent(a.user_id));

  // Build Agent × Stage matrix — canonical order from @/lib/ui (same as cards + Import dropdown)
  const ORDER = ALL_STATUSES;

  const stagesInData = Array.from(
    new Set(stageFilteredLeads.map((l: any) => l.crm_status || l.lead_status || 'Fresh Leads'))
  );
  const stages = stagesInData.sort((a: any, b: any) => {
    const ia = ORDER.indexOf(a as string);
    const ib = ORDER.indexOf(b as string);
    if (ia === -1 && ib === -1) return String(a).localeCompare(String(b));
    return ia === -1 ? 1 : ib === -1 ? -1 : ia - ib;
  });

  const displayStages = stageParam ? [stageParam] : stages;

  // Group by agent (name resolution via profile; fallback to raw uuid)
  const nameOf = (uid: string | null | undefined): string => {
    if (!uid) return 'Unassigned';
    const p = profiles.find((x: any) => x.id === uid);
    return p?.full_name || p?.email || uid;
  };

  const byAgent = new Map<string, Map<string, number>>();
  const totalsByAgent = new Map<string, number>();
  for (const lead of stageFilteredLeads) {
    const stage = lead.crm_status || lead.lead_status || 'Fresh Leads';
    const agentName = ownerOf(lead) || '';
    if (!byAgent.has(agentName)) byAgent.set(agentName, new Map());
    const m = byAgent.get(agentName)!;
    m.set(stage, (m.get(stage) || 0) + 1);
    totalsByAgent.set(agentName, (totalsByAgent.get(agentName) || 0) + 1);
  }

  const agents = Array.from(byAgent.keys());
  const rows = agents
    .map((agent) => {
      const counts = displayStages.map((s) => byAgent.get(agent)?.get(s) || 0);
      const total = totalsByAgent.get(agent) || 0;
      return { agent: nameOf(agent), userId: agent, counts, total };
    })
    .sort((a, b) => b.total - a.total);

  const columnTotals = displayStages.map((_, idx) =>
    rows.reduce((sum, r) => sum + r.counts[idx], 0)
  );
  const grandTotal = columnTotals.reduce((sum, v) => sum + v, 0);

  // ── Per-agent performance: calls outcomes + actions (from real DB tables) ──
  // Call outcome columns follow the same buckets used across the app:
  //   connected/noAnswer mirror src/lib/callVerification.ts + reports summary.
  const perfByAgentId = new Map<
    string,
    {
      calls: number;
      connected: number;
      noAnswer: number;
      incoming: number;
      shortCalls: number;
      durationSeconds: number;
      reached: number;
      notInterested: number;
      callbacks: number;
      whatsapp: number;
      emails: number;
      meetings: number;
      notes: number;
      actionsTotal: number;
      byAction: Record<string, number>;
    }
  >();

  const ensurePerf = (uid: string) => {
    if (!perfByAgentId.has(uid)) {
      perfByAgentId.set(uid, {
        calls: 0,
        connected: 0,
        noAnswer: 0,
        incoming: 0,
        shortCalls: 0,
        durationSeconds: 0,
        reached: 0,
        notInterested: 0,
        callbacks: 0,
        whatsapp: 0,
        emails: 0,
        meetings: 0,
        notes: 0,
        actionsTotal: 0,
        byAction: {},
      });
    }
    return perfByAgentId.get(uid)!;
  };

  for (const c of scopedCalls) {
    const p = ensurePerf(c.user_id);
    const ch = (c.channel || '').toLowerCase();
    if (ch === 'whatsapp') p.whatsapp++;
    if (ch === 'email') p.emails++;
    if (ch === 'meeting' || ch === 'site visit') p.meetings++;
    if (ch !== 'call') continue;
    p.calls++;
    p.durationSeconds += Number(c.duration_seconds) || 0;
    const category = verifyCall(c).category;
    if (category === 'Successful') p.connected++;
    if (category === 'No Answer') p.noAnswer++;
    if (category === 'Short Call') p.shortCalls++;
    if (c.direction === 'incoming') p.incoming++;
    if (c.outcome === 'Reached') p.reached++;
    if (c.outcome === 'Not Interested') p.notInterested++;
    if (c.outcome === 'Call back later') p.callbacks++;
  }
  for (const a of scopedActivity) {
    const p = ensurePerf(a.user_id);
    const t = a.action_type || 'Action';
    const n = Number(a.n);
    p.byAction[t] = (p.byAction[t] || 0) + n;
    p.actionsTotal += n;
    if (/note|comment added/i.test(t)) p.notes += n;
  }
  const performance = Array.from(new Set([...agents, ...perfByAgentId.keys()]))
    .filter(Boolean)
    .map((uid) => {
      const base = ensurePerf(uid);
      return {
        agent: nameOf(uid),
        userId: uid,
        ...base,
        reachPct: base.calls ? Math.round((100 * base.connected) / base.calls) : 0,
      };
    })
    .sort((a, b) => b.calls - a.calls);

  // Filter options for UI
  const allLeadsForOptions = leads;
  const projectOptions = Array.from(
    new Set((allLeadsForOptions as any[]).map((l: any) => l.project).filter(Boolean))
  ).sort();
  // Sources: the one shared list (public.lead_sources, retired ones included), plus any value leads carry that is not in it.
  const { data: sourceRows } = await supabase
    .from('lead_sources')
    .select('name')
    .order('name')
    .range(0, 9999);
  const sourceOptions = Array.from(
    new Set(
      [
        ...((sourceRows as any[]) || []).map((r: any) => String(r.name || '').trim()),
        ...(allLeadsForOptions as any[]).map((l: any) => l.source),
      ].filter(Boolean)
    )
  ).sort((a, b) => String(a).localeCompare(String(b)));

  return NextResponse.json({
    stages: displayStages,
    rows,
    columnTotals,
    grandTotal,
    performance,
    filterOptions: {
      projects: projectOptions,
      sources: sourceOptions,
      teams: teams.map((t: any) => ({ id: t.id, name: t.name })),
      teamLeaders: teams
        .filter((t: any) => t.leader_id)
        .map((t: any) => {
          const p = profiles.find((x: any) => x.id === t.leader_id);
          return {
            id: t.leader_id,
            name: p?.full_name || 'Unknown',
            teamId: t.id,
            teamName: t.name,
          };
        }),
      stages: ORDER,
    },
  });
}
