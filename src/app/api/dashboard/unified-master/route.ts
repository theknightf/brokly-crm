import { workingDayCount,cairoDay, moveDay, periodQuery,reportRange } from '@/lib/reportMetrics';
import {cairoMinutesOfISO} from '@/lib/attendanceLogic';
import { NextResponse } from 'next/server';
import { fetchAllRows } from '@/lib/supabase/fetchAllRows';
import { createClient } from '@/lib/supabase/server';
import { isAdminRole } from '@/lib/roles';
import { loadOfficeHours } from '@/lib/officeHours';
import { isFridayHoliday, isFridayInTimeZone } from '@/lib/attendanceLogic';

export const dynamic = 'force-dynamic';

function pad(n: number) { return String(n).padStart(2, '0'); }
function localDay(offset=0){return moveDay(cairoDay(),offset);}
function monthRange(y: number, m: number) {
  const from = `${y}-${pad(m + 1)}-01`;
  const last = new Date(y, m + 1, 0).getDate();
  return { from, to: `${y}-${pad(m + 1)}-${pad(last)}` };
}
const minutesOfDay=cairoMinutesOfISO;
function durationHours(a?: string | null, b?: string | null) {
  if (!a || !b) return 0;
  const x = new Date(a).getTime(), y = new Date(b).getTime();
  if (Number.isNaN(x) || Number.isNaN(y) || y <= x) return 0;
  return (y - x) / 3600000;
}
function statusOf(rec: any, tol: number) {
  if (!rec?.check_in_time) return 'absent';
  const m = minutesOfDay(rec.check_in_time);
  return m < 0 ? 'present' : m <= tol ? 'present' : 'late';
}

// Scoring per spec: 40% Valid Calls, 30% Attendance, 30% Dress
function callScore(calls: number, valid: number) {
  if (calls === 0) return 0;
  const vol = Math.min(100, (valid / 20) * 100);
  return Math.round(vol);
}
function attendanceScore(present: number, total: number, late: number) {
  if (total === 0) return 0;
  const rate = (present / total) * 100;
  const punct = present > 0 ? ((present - late) / present) * 100 : 0;
  return Math.round(rate * 0.5 + punct * 0.5);
}
function dressScore(avg: number | null) {
  return avg == null ? 0 : Math.round((avg / 5) * 100);
}

// In-memory server cache for unified master dashboard (10s TTL)
const masterServerCache = new Map<string, { expiresAt: number; payload: any }>();

// GET /api/dashboard/unified-master?range=week|month
// Identical for Admin and Owner - single unified executive view per spec
export async function GET(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { data: actor } = await supabase.from('user_profiles').select('id, role, is_active').eq('id', user.id).maybeSingle();
  if (!actor || actor.is_active === false || !isAdminRole(actor.role)) return NextResponse.json({ error: 'Forbidden: Admin/Owner only' }, { status: 403 });

  const url = new URL(request.url);
  const rangeParam = url.searchParams.get('range') || 'week';
  const cacheKey = `${actor.id}:${rangeParam}:${actor.role}`;
  const cached = masterServerCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return NextResponse.json(cached.payload);
  }

  const office = await loadOfficeHours(supabase as any);
  const today = localDay(0);
  const weekAgo = localDay(-6);
  const now = new Date(today+'T12:00:00');
  const thisMonth = monthRange(now.getFullYear(), now.getMonth());
  const prevMonth = monthRange(now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear(), now.getMonth() === 0 ? 11 : now.getMonth() - 1);
  const period = rangeParam === 'month' ? {from:thisMonth.from,to:today} : { from: weekAgo, to: today };

  const [profilesRes, todayRes, periodRes, monthRes, expensesThisRes, expensesPrevRes, activityRes, leadsRes, callsRes, evalsRes, deductionsRes, notificationsRes] = await Promise.all([
    supabase.from('user_profiles').select('id, full_name, email, role, is_active, team_id').order('full_name'),
    supabase.from('attendance').select('user_id, check_in_time, check_out_time').eq('attendance_date', today),
    fetchAllRows((a,b)=>supabase.from('attendance').select('user_id, attendance_date, check_in_time, check_out_time').gte('attendance_date', period.from).lte('attendance_date', period.to).order('id').range(a,b)),
    fetchAllRows((a,b)=>supabase.from('attendance').select('user_id, attendance_date, check_in_time, check_out_time').gte('attendance_date', thisMonth.from).lte('attendance_date', thisMonth.to).order('id').range(a,b)),
    fetchAllRows((a,b)=>supabase.from('expenses').select('amount, expense_date, category').gte('expense_date', thisMonth.from).lte('expense_date', thisMonth.to).order('id').range(a,b)),
    fetchAllRows((a,b)=>supabase.from('expenses').select('amount, expense_date, category').gte('expense_date', prevMonth.from).lte('expense_date', prevMonth.to).order('id').range(a,b)),
    supabase.from('activity_log').select('user_id, action_type, detail, created_at').order('created_at', { ascending: false }).limit(80),
    // Paged: a single select is capped at 1000 rows by PostgREST, which made every KPI stop at 1000.
    fetchAllRows((from, to) => supabase.from('leads').select('crm_status, lead_status, assigned_to, source, total_price, final_price, budget_min, budget_max, created_at, updated_at').order('id').range(from, to)),
    fetchAllRows((from, to) => periodQuery(supabase.from('call_logs').select('user_id, outcome, is_valid, created_at, duration_seconds').eq('channel','Call'),reportRange(period.from,period.to)).order('id').range(from,to)),
    supabase.from('evaluations').select('employee_id, dress_code_rating, date').gte('date', period.from).lte('date', period.to),
    supabase.from('payroll_deductions').select('id, user_id, reason, amount, month_year, is_applied, source_ref, created_at').order('created_at', { ascending: false }).limit(50),
    supabase.from('notifications').select('id, user_id, title, message, is_read, created_at').order('created_at', { ascending: false }).limit(20),
  ]);
  if([profilesRes,todayRes,periodRes,monthRes,expensesThisRes,expensesPrevRes,leadsRes,callsRes].some(x=>x.error)) return NextResponse.json({error:'Incomplete dashboard data'},{status:500});

  const profiles = (profilesRes.data || []).filter((p: any) => p.is_active !== false);
  const employees = profiles.filter((p: any) => p.role !== 'owner' && p.role !== 'admin' && p.role !== 'limited_admin');
  const totalEmployees = employees.length;

  // Friday is a weekly holiday — nobody is absent or late, hours still count.
  const fridayToday = isFridayInTimeZone();

  // Today's attendance
  const todayMap: Record<string, any> = {};
  (todayRes.data || []).forEach((r: any) => (todayMap[r.user_id] = r));
  let presentToday = 0, lateToday = 0;
  employees.forEach((e: any) => {
    const rec = todayMap[e.id];
    if (rec?.check_in_time) {
      presentToday++;
      if (!fridayToday && statusOf(rec, office.toleranceMinutes) === 'late') lateToday++;
    }
  });
  const absentToday = fridayToday ? 0 : totalEmployees - presentToday;

  // Period attendance aggregates
  const periodByUser: Record<string, { present: number; late: number; hours: number }> = {};
  const employeeIds=new Set(employees.map((e:any)=>e.id));
  const seen=new Set<string>();
  (periodRes.data || []).forEach((r: any) => {
    if(!employeeIds.has(r.user_id)||!r.check_in_time||seen.has(r.user_id+r.attendance_date))return;
    seen.add(r.user_id+r.attendance_date);
    const s = statusOf(r, office.toleranceMinutes);
    const cur = periodByUser[r.user_id] || { present: 0, late: 0, hours: 0 };
    if (!isFridayHoliday(r.attendance_date)) cur.present++;
    if (s === 'late' && !isFridayHoliday(r.attendance_date)) cur.late++;
    cur.hours += durationHours(r.check_in_time, r.check_out_time);
    periodByUser[r.user_id] = cur;
  });
  const workingDays = Math.max(1,workingDayCount(period.from,today));
  const totalHours = Object.values(periodByUser).reduce((s, v) => s + v.hours, 0);
  const avgHours = employees.length ? totalHours / employees.length : 0;

  // Calls grouped
  const callsByUser = new Map<string, any[]>();
  (callsRes.data || []).forEach((c: any) => {
    if (!callsByUser.has(c.user_id)) callsByUser.set(c.user_id, []);
    callsByUser.get(c.user_id)!.push(c);
  });
  // Evaluations grouped
  const evalByUser = new Map<string, any[]>();
  (evalsRes.data || []).forEach((e: any) => {
    if (!evalByUser.has(e.employee_id)) evalByUser.set(e.employee_id, []);
    evalByUser.get(e.employee_id)!.push(e);
  });

  // Leaderboard weighted 40/30/30
  const leaderboard = employees.map((e: any) => {
    const v = periodByUser[e.id] || { present: 0, late: 0, hours: 0 };
    const calls = callsByUser.get(e.id) || [];
    const validCalls = calls.filter((c: any) => c.is_valid !== false).length;
    const totalCalls = calls.length;
    const evals = evalByUser.get(e.id) || [];
    const avgDress = evals.length ? evals.reduce((s: number, x: any) => s + x.dress_code_rating, 0) / evals.length : null;
    const c = callScore(totalCalls, validCalls);
    const a = attendanceScore(v.present, workingDays, v.late);
    const d = dressScore(avgDress);
    const total = Math.round(c * 0.40 + a * 0.30 + d * 0.30);
    return { id: e.id, name: e.full_name || e.email, role: e.role, email: e.email, scores: { callScore: c, attendanceScore: a, dressScore: d, totalScore: total }, totalScore: total, metrics: { totalCalls, validCalls, presentDays: v.present, avgDress } };
  }).sort((a: any, b: any) => b.totalScore - a.totalScore).map((r: any, i: number) => ({ ...r, rank: i + 1 }));

  // Expenses & pipeline
  const totalThis = (expensesThisRes.data || []).reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  const totalPrev = (expensesPrevRes.data || []).reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  const changePct = totalPrev ? Math.round(((totalThis - totalPrev) / totalPrev) * 100) : 0;
  const byCategory: Record<string, number> = {};
  (expensesThisRes.data || []).forEach((e: any) => { byCategory[e.category] = (byCategory[e.category] || 0) + (Number(e.amount) || 0); });
  const categories = Object.entries(byCategory).map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount);

  const STATUSES_CANON = ['All Leads','Duplicate Leads','Fresh Leads','Cold Calls','Pending Leads','Following Up','Meeting','Follow Up After Meeting','Cancellation','Done Deal','Not Interested','Interested','Wrong Number','Data Rotation','Closed Number','No Answer','No Answer At All','Low Budget','Reschedule Meeting','Reservation'] as const;
  const canonMap = new Map<string,string>(STATUSES_CANON.map(s=>[s.toLowerCase(), s]));
  const normalizeStatus = (raw: any): string => {
    const t = String(raw||'').trim().toLowerCase().replace(/[_-]+/g,' ').replace(/\s+/g,' ');
    if (t==='not intereted' || t==='not_interested' || t==='not-interested' || t==='lost') return 'not interested';
    return t;
  };
  const toCanonical = (raw: any): string => {
    const n = normalizeStatus(raw);
    return canonMap.get(n) || (raw ? String(raw).trim() : 'Unknown');
  };
  const leadsByStage: Record<string, number> = {};
  const leadsByStageNorm: Record<string, number> = {};
  const leadSources: Record<string, number> = {};
  let doneDealRevenue = 0;
  (leadsRes.data || []).forEach((l: any) => {
    const raw = String(l.crm_status || l.lead_status || 'Unknown');
    const canon = toCanonical(raw);
    leadsByStage[canon] = (leadsByStage[canon] || 0) + 1;
    // keep normalized bucket for 19-stage real classification (exposes typo-fixed)
    leadsByStageNorm[canon] = (leadsByStageNorm[canon] || 0) + 1;
    const src = String(l.source || 'Unknown');
    leadSources[src] = (leadSources[src] || 0) + 1;
    const isDone = /done deal|d\.deal|won/i.test(canon);
    if (isDone) doneDealRevenue += Number(l.final_price || l.total_price || 0);
  });
  const leadSummary = { total: (leadsRes.data || []).length, byStage: Object.entries(leadsByStage).map(([stage, count]) => ({ stage, count })).sort((a, b) => b.count - a.count), byStageNormalized: leadsByStageNorm, bySource: Object.entries(leadSources).map(([source, count]) => ({ source, count })).sort((a,b)=>b.count-a.count), doneDealRevenue };

  // 7-stage KPI mapping per spec: New Fresh, New Cold, Leads Pending, Calls Answer, No Answer, Cancel, D.Deal
  function mapStage(s: string): keyof typeof stageCounts {
    const t = s.toLowerCase().trim();
    if (t.includes('fresh') || t === 'new fresh') return 'newFresh';
    if (t.includes('cold') || t === 'new cold') return 'newCold';
    if (t.includes('pending') || t.includes('following')) return 'leadsPending';
    if (t.includes('calls answer') || t.includes('calls answered') || t === 'meeting' || t === 'interested') return 'callsAnswer';
    if (t.includes('no answer')) return 'noAnswer';
    if (t.includes('cancel') || t.includes('cancellation')) return 'cancel';
    if (t.includes('done deal') || t.includes('d.deal') || t === 'won') return 'doneDeal';
    // fallback heuristics
    if (t === 'fresh leads') return 'newFresh';
    if (t === 'cold calls') return 'newCold';
    if (t === 'pending leads') return 'leadsPending';
    if (t === 'no answer at all' || t === 'closed number' || t === 'wrong number') return 'noAnswer';
    if (t === 'not interested' || t === 'low budget') return 'cancel';
    return 'leadsPending';
  }
  const stageCounts: Record<'newFresh'|'newCold'|'leadsPending'|'callsAnswer'|'noAnswer'|'cancel'|'doneDeal', number> = { newFresh:0, newCold:0, leadsPending:0, callsAnswer:0, noAnswer:0, cancel:0, doneDeal:0 };
  (leadsRes.data || []).forEach((l:any)=>{ const k = mapStage(String(l.crm_status||l.lead_status||'')); stageCounts[k]++; });
  const totalLeadsForPct = Math.max(1, leadSummary.total);
  const leadStageStats = {
    newFresh: { count: stageCounts.newFresh, percentage: `${Math.round(stageCounts.newFresh/totalLeadsForPct*100)}%` },
    newCold: { count: stageCounts.newCold, percentage: `${Math.round(stageCounts.newCold/totalLeadsForPct*100)}%` },
    leadsPending: { count: stageCounts.leadsPending, percentage: `${Math.round(stageCounts.leadsPending/totalLeadsForPct*100)}%` },
    callsAnswer: { count: stageCounts.callsAnswer, percentage: `${Math.round(stageCounts.callsAnswer/totalLeadsForPct*100)}%` },
    noAnswer: { count: stageCounts.noAnswer, percentage: `${Math.round(stageCounts.noAnswer/totalLeadsForPct*100)}%` },
    cancel: { count: stageCounts.cancel, percentage: `${Math.round(stageCounts.cancel/totalLeadsForPct*100)}%` },
    doneDeal: { count: stageCounts.doneDeal, revenue: doneDealRevenue, percentage: `${Math.round(stageCounts.doneDeal/totalLeadsForPct*100)}%` },
  };

  const profilesById: Record<string, string> = {};
  profiles.forEach((p: any) => (profilesById[p.id] = p.full_name || p.email));
  const timeline = (activityRes.data || []).map((a: any) => ({ id: a.id, employee: profilesById[a.user_id] || 'Unknown', action: a.action_type, detail: a.detail || '', createdAt: a.created_at }));

  // Deductions & notifications for hub
  const recentDeductions = deductionsRes.data || [];
  const recentNotifications = notificationsRes.data || [];
  const pendingDeductions = recentDeductions.filter((d: any) => !d.is_applied).length;
  const totalDeductionAmount = recentDeductions.reduce((s:number,d:any)=>s+Number(d.amount||0),0);
  const conversionRate = leadSummary.total ? Math.round((stageCounts.doneDeal/leadSummary.total)*1000)/10 : 0;

  const teamPerformance = {
    totalEmployees, presentToday, absentToday, lateToday,
    avgHours: Math.round(avgHours*10)/10, totalHours: Math.round(totalHours*10)/10,
    attendanceRate: Math.round((Object.values(periodByUser).reduce((s,v)=>s+v.present,0)/Math.max(1, workingDays*totalEmployees))*100),
    leaderboardTop3: leaderboard.slice(0,3),
    avgScore: leaderboard.length ? Math.round(leaderboard.reduce((s:any,r:any)=>s+r.totalScore,0)/leaderboard.length) : 0,
  };
  const payrollDeductionsSummary = {
    pending: pendingDeductions, total: recentDeductions.length,
    totalAmount: Math.round(totalDeductionAmount*100)/100,
    applied: recentDeductions.filter((d:any)=>d.is_applied).length,
    recent: recentDeductions.slice(0,5),
  };

  const payload = {
    generated_at: new Date().toISOString(),
    range: rangeParam,
    period,
    actor: { id: actor.id, role: actor.role },
    summary: {
      totalEmployees, presentToday, absentToday, lateToday,
      avgHours: Math.round(avgHours * 10) / 10,
      totalHours: Math.round(totalHours * 10) / 10,
      attendanceRate: Math.round((Object.values(periodByUser).reduce((s, v) => s + v.present, 0) / Math.max(1, workingDays * totalEmployees)) * 100),
      expensesThisMonth: totalThis, expensesPrevMonth: totalPrev, expensesChangePct: changePct,
      totalLeads: leadSummary.total,
      pendingDeductions,
      conversionRate,
      doneDealRevenue,
    },
    attendanceOverview: { present: presentToday, absent: absentToday, late: lateToday, leave: 0 },
    leaderboard, // weighted 40/30/30
    leadSummary,
    leadStageStats,
    teamPerformance,
    payrollDeductionsSummary,
    conversionMetrics: { total: leadSummary.total, doneDeal: stageCounts.doneDeal, conversionRate, revenue: doneDealRevenue },
    expenses: { totalThis, totalPrev, changePct, categories },
    timeline,
    deductions: { recent: recentDeductions, pending: pendingDeductions, total: recentDeductions.length },
    notifications: { recent: recentNotifications, unread: recentNotifications.filter((n: any) => !n.is_read).length },
    operationalControls: {
      canEvaluateDressCode: true,
      canAssignLeads: true,
      canRotateLeads: true,
      canApproveFlaggedCalls: true,
    },
  };

  if (masterServerCache.size > 100) {
    const nowMs = Date.now();
    for (const [k, v] of masterServerCache.entries()) {
      if (v.expiresAt <= nowMs) masterServerCache.delete(k);
    }
  }
  masterServerCache.set(cacheKey, { expiresAt: Date.now() + 10_000, payload });

  return NextResponse.json(payload);
}
