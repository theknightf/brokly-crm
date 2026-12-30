import { fetchAllRows } from '@/lib/supabase/fetchAllRows';
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';

import { ownerOf, periodQuery, reportRange } from '@/lib/reportMetrics';
import { verifyCall } from '@/lib/callVerification';
export const dynamic = 'force-dynamic';

/**
 * GET /api/reports/goals-summary
 * Query: ?from=YYYY-MM-DD&to=YYYY-MM-DD
 * Returns per-agent standardized Lead Lifecycle Stages breakdown:
 *  New Fresh, New Cold, Leads Pending, Calls Answer, No Answer, Cancel, D.Deal
 * + totalCalls (verified) + targetDeals + goalProgress
 */
function mapStageToBucket(
  status: string
): 'newFresh' | 'newCold' | 'pending' | 'callsAnswer' | 'noAnswer' | 'cancel' | 'doneDeal' | null {
  const t = (status || '').toLowerCase().trim();
  if (!t) return null;
  if (t === 'fresh leads' || t === 'new fresh' || t.includes('fresh')) return 'newFresh';
  if (t === 'cold calls' || t === 'new cold' || t.includes('cold')) return 'newCold';
  if (t.includes('pending') || t.includes('following')) return 'pending';
  if (
    t === 'done deal' ||
    t === 'd.deal' ||
    t === 'won' ||
    t.includes('done deal') ||
    t.includes('d.deal')
  )
    return 'doneDeal';
  if (t.includes('cancel') || t.includes('cancellation')) return 'cancel';
  if (t.includes('no answer')) return 'noAnswer';
  if (t === 'calls answer' || t === 'calls answered' || t === 'meeting' || t === 'interested')
    return 'callsAnswer';
  // fallbacks
  if (
    t === 'not interested' ||
    t === 'low budget' ||
    t === 'duplicate leads' ||
    t === 'closed number' ||
    t === 'wrong number' ||
    t === 'data rotation'
  )
    return 'cancel';
  if (t === 'reservation') return 'pending';
  return 'pending';
}

export async function GET(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const url = new URL(request.url);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  let range;
  try {
    range = reportRange(from, to);
  } catch {
    return NextResponse.json({ error: 'Invalid date range' }, { status: 400 });
  }

  // Fetch needed data
  const [profilesRes, leadsRes, callsRes, kpiRes] = await Promise.all([
    supabase
      .from('user_profiles')
      .select('id, full_name, email, role, avatar_url, team_id, is_active')
      .eq('is_active', true)
      .order('full_name'),
    fetchAllRows((x, y) =>
      periodQuery(
        supabase
          .from('leads')
          .select('id,crm_status,lead_status,assigned_to,created_by,created_at'),
        range
      )
        .order('id')
        .range(x, y)
    ),
    fetchAllRows((x, y) =>
      periodQuery(
        supabase
          .from('call_logs')
          .select(
            'id,user_id,outcome,duration_seconds,is_valid,is_flagged,created_at,channel,direction'
          )
          .eq('channel', 'Call'),
        range
      )
        .order('id')
        .range(x, y)
    ),
    supabase.from('kpi_targets').select('metric, target_value, target_role').eq('is_active', true),
  ]);

  if (profilesRes.error)
    return NextResponse.json({ error: profilesRes.error.message }, { status: 500 });
  if (leadsRes.error || callsRes.error || kpiRes.error)
    return NextResponse.json({ error: 'Incomplete goals data' }, { status: 500 });
  const profiles = (profilesRes.data || []).filter(
    (p: any) => !['owner', 'admin', 'limited_admin'].includes(p.role)
  );
  const leads = leadsRes.data;
  const calls = callsRes.data;

  // Determine targetDeals: first kpi where metric = deals / targetDeals / Won / Done Deal
  let targetDeals = 0;
  const kpis = (kpiRes.data || []) as any[];
  const dealKpi =
    kpis.find((k) => /deals|won|done/i.test(k.metric || '')) ||
    kpis.find((k) => k.metric === 'deals');
  if (dealKpi && Number(dealKpi.target_value) > 0) targetDeals = Number(dealKpi.target_value);
  // fallback: if no kpi, try company_settings?
  if (!dealKpi) {
    try {
      const { data: cs } = await supabase
        .from('company_settings')
        .select('value')
        .eq('key', 'kpiTargets')
        .maybeSingle();
      const v = (cs as any)?.value;
      if (v && Array.isArray(v)) {
        const fk = v.find((x: any) => /deals/i.test(x.metric));
        if (fk && Number(fk.target_value) > 0) targetDeals = Number(fk.target_value);
      }
    } catch {}
  }

  // Build per-agent aggregation
  const byAgent = new Map<
    string,
    {
      agentId: string;
      agentName: string;
      avatarUrl: string | null;
      role: string;
      stages: {
        newFresh: number;
        newCold: number;
        pending: number;
        callsAnswer: number;
        noAnswer: number;
        cancel: number;
        doneDeal: number;
      };
      totalCalls: number;
    }
  >();

  for (const p of profiles) {
    byAgent.set(p.id, {
      agentId: p.id,
      agentName: p.full_name || p.email || 'Unknown',
      avatarUrl: p.avatar_url || null,
      role: p.role || 'agent',
      stages: {
        newFresh: 0,
        newCold: 0,
        pending: 0,
        callsAnswer: 0,
        noAnswer: 0,
        cancel: 0,
        doneDeal: 0,
      },
      totalCalls: 0,
    });
  }

  // Leads -> stages (5 lead-based buckets)
  for (const lead of leads) {
    const assignee = ownerOf(lead);
    if (!assignee || !byAgent.has(assignee)) continue;
    const bucket = mapStageToBucket(String(lead.crm_status || lead.lead_status || ''));
    if (!bucket) continue;
    // Lead stages never contribute to the phone outcome columns.
    if (bucket !== 'callsAnswer' && bucket !== 'noAnswer') byAgent.get(assignee)!.stages[bucket]++;
  }
  for (const call of calls) {
    const rec = byAgent.get(call.user_id);
    if (!rec) continue;
    if (call.is_valid === false) continue;
    rec.totalCalls++;
    const category = verifyCall(call).category;
    if (category === 'Successful') rec.stages.callsAnswer++;
    if (category === 'No Answer') rec.stages.noAnswer++;
  }

  const agentGoals = Array.from(byAgent.values())
    .filter(
      (a) =>
        a.stages.newFresh +
          a.stages.newCold +
          a.stages.pending +
          a.stages.callsAnswer +
          a.stages.noAnswer +
          a.stages.cancel +
          a.stages.doneDeal +
          a.totalCalls >
        0
    )
    .map((a) => {
      const done = a.stages.doneDeal;
      const progress = targetDeals > 0 ? Math.round((done / targetDeals) * 1000) / 10 : 0;
      return {
        agentId: a.agentId,
        agentName: a.agentName,
        avatarUrl: a.avatarUrl,
        role: a.role,
        targetDeals,
        stages: { ...a.stages },
        totalCalls: a.totalCalls,
        goalProgress: progress,
      };
    })
    .sort(
      (a, b) =>
        b.goalProgress - a.goalProgress ||
        b.stages.doneDeal - a.stages.doneDeal ||
        b.totalCalls - a.totalCalls
    );

  // Also include agents with zero activity? No, filtered out

  return NextResponse.json({
    from: from || null,
    to: to || null,
    generated_at: new Date().toISOString(),
    targetDeals,
    agentGoals,
  });
}
