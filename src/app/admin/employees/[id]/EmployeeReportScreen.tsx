'use client';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Loader2,
  CalendarDays,
  PhoneCall,
  MessageCircle,
  MapPin,
  Bell,
  Wallet,
  Users,
  Clock,
  CheckCircle2,
  XCircle,
  Download,
  User as UserIcon,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/contexts/LanguageContext';
import EmptyState from '@/components/ui/EmptyState';
import { exportCSV } from '@/lib/exportReport';
import { roleLabelOf, STATUS_COLORS } from '@/lib/ui';
import {
  AttendanceTabC,
  CallsTabC,
  ExpensesTabC,
  FollowupsTabC,
  LeadsTabC,
  NotesTabC,
  TimelineTab,
  VisitsTabC,
} from './EmployeeTabs';

interface Employee {
  id: string;
  full_name: string;
  email: string;
  role: string;
  phone?: string | null;
  is_active?: boolean;
}

interface Summary {
  days_worked: number;
  work_hours_label: string;
  work_hours_seconds: number;
  hours_worked: number;
  active_hours_label: string;
  actions: number;
  actions_basis?: 'calls' | 'notes';
  notes?: number;
  status_updates?: number;
  answered_calls?: number;
  leads_created: number;
  leads_assigned: number;
  leads_owned_total?: number;
  leads_unworked?: number;
  calls: number;
  whatsapp: number;
  emails: number;
  contact_messages: number;
  call_hours_label: string;
  followups: number;
  followups_completed: number;
  followups_overdue: number;
  followup_rate: number;
  overdue_leads: number;
  site_visits: number;
  site_visits_completed: number;
  site_visits_verified: number;
  expenses_total: number;
}

interface ReportData {
  employee: Employee;
  from: string;
  to: string;
  summary: Summary;
  score: number;
  grade: string;
  category_scores: Record<string, number>;
  lost_points: { reason: string; points: number }[];
  attendance: any[];
  leads: any[];
  calls: any[];
  followups: any[];
  visits: any[];
  expenses: any[];
  timeline: any[];
}

type PeriodKey = 'today' | 'week' | 'month' | 'custom';

function pad(n: number) {
  return String(n).padStart(2, '0');
}

function periodRange(key: PeriodKey, customFrom?: string, customTo?: string): { from: string; to: string } {
  if (key === 'custom') return { from: customFrom || '', to: customTo || '' };
  const now = new Date();
  if (key === 'today') {
    const s = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    return { from: s, to: s };
  }
  if (key === 'week') {
    const dow = (now.getDay() + 6) % 7;
    const a = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow);
    const b = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow + 6);
    return { from: `${a.getFullYear()}-${pad(a.getMonth() + 1)}-${pad(a.getDate())}`, to: `${b.getFullYear()}-${pad(b.getMonth() + 1)}-${pad(b.getDate())}` };
  }
  return {
    from: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`,
    to: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate())}`,
  };
}

function fmtDateTime(iso?: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function fmtTime(iso?: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function StatCard({
  icon,
  label,
  value,
  sub,
}: {
  icon: React.ReactNode;
  label: string;
  value: string | number;
  sub?: string;
}) {
  return (
    <div className="bg-card border border-border rounded-2xl p-4">
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">{icon}</span>
        {label}
      </div>
      <p className="text-2xl font-extrabold tabular-nums text-foreground mt-2">{value}</p>
      {sub ? <p className="text-[11px] text-muted-foreground mt-0.5">{sub}</p> : null}
    </div>
  );
}

export default function EmployeeReportScreen({ employeeId }: { employeeId: string }) {
  const { t } = useLanguage();
  const router = useRouter();
  const [data, setData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [period, setPeriod] = useState<PeriodKey>('month');
  const [customFrom, setCustomFrom] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
  });
  const [customTo, setCustomTo] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  });
  const [tab, setTab] = useState<'overview' | 'notes' | 'timeline' | 'attendance' | 'calls' | 'visits' | 'leads' | 'followups' | 'expenses'>('overview');

  const { from, to } = useMemo(() => periodRange(period, customFrom, customTo), [period, customFrom, customTo]);

  const load = useCallback(
    async (frm: string, too: string) => {
      setLoading(true);
      setError('');
      try {
        const res = await fetch(`/api/employees/${employeeId}/report?from=${encodeURIComponent(frm)}&to=${encodeURIComponent(too)}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Failed to load report');
        setData(json);
      } catch (e: any) {
        setError(e?.message || 'Failed to load report');
        setData(null);
      } finally {
        setLoading(false);
      }
    },
    [employeeId]
  );

  useEffect(() => {
    if (from && to) load(from, to);
  }, [from, to, load]);

  const exportReport = () => {
    if (!data) return;
    const s = data.summary;
    const rows: unknown[][] = [
      ['Days worked', s.days_worked],
      ['Work hours', s.work_hours_label],
      ['Active hours', s.active_hours_label],
      ['Leads created', s.leads_created],
      ['Total actions', s.actions],
      ['Actions counted from', s.actions_basis === 'calls' ? 'calls' : 'written notes'],
      ['Notes', s.notes ?? 0],
      ['Stage changes', s.status_updates ?? 0],
      ['Leads assigned', s.leads_assigned],
      ['Leads with no note or call', s.leads_unworked ?? 0],
      ['Calls', s.calls],
      ['WhatsApp messages', s.whatsapp],
      ['Emails', s.emails],
      ['Call time', s.call_hours_label],
      ['Follow-ups', s.followups],
      ['Follow-ups completed', s.followups_completed],
      ['Overdue follow-ups', s.followups_overdue],
      ['Site visits', s.site_visits],
      ['Site visits completed', s.site_visits_completed],
      ['Verified site visits', s.site_visits_verified],
      ['Performance score', data.score],
      ['Grade', data.grade],
    ];
    exportCSV(`employee-report-${data.employee.full_name.replace(/\s+/g, '-')}-${from}-${to}`, ['Metric', 'Value'], rows);
  };

  const tabs: { key: typeof tab; label: string; icon: React.ReactNode; count?: number }[] = [
    { key: 'overview', label: 'Overview', icon: <UserIcon size={14} /> },
    { key: 'notes', label: 'Notes', icon: <MessageCircle size={14} /> },
    { key: 'timeline', label: 'Timeline', icon: <Clock size={14} />, count: data?.timeline?.length },
    { key: 'attendance', label: 'Attendance', icon: <CalendarDays size={14} />, count: data?.attendance?.length },
    { key: 'calls', label: 'Calls', icon: <PhoneCall size={14} />, count: data?.calls?.length },
    { key: 'visits', label: 'Visits', icon: <MapPin size={14} />, count: data?.visits?.length },
    { key: 'leads', label: 'Leads', icon: <Users size={14} />, count: data?.leads?.length },
    { key: 'followups', label: 'Follow-ups', icon: <Bell size={14} />, count: data?.followups?.length },
    { key: 'expenses', label: 'Expenses', icon: <Wallet size={14} />, count: data?.expenses?.length },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            onClick={() => (window.history.length > 1 ? router.back() : router.push('/'))}
            className="w-10 h-10 rounded-xl border border-border flex items-center justify-center text-muted-foreground hover:bg-muted active:scale-95 transition-transform flex-shrink-0"
            aria-label="Back"
          >
            <ArrowLeft size={17} className="rtl:rotate-180" />
          </button>
          <span className="flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-2xl bg-primary/15 text-lg font-extrabold text-primary">
            {data?.employee?.full_name
              ? data.employee.full_name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase()
              : <UserIcon size={22} />}
          </span>
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-foreground truncate">
              {data?.employee?.full_name || 'Employee report'}
            </h1>
            {data ? (
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                <span className="rounded-full bg-primary/10 px-2.5 py-0.5 font-semibold text-primary">{roleLabelOf(data.employee.role)}</span>
                <span className={`rounded-full px-2.5 py-0.5 font-semibold ${data.employee.is_active === false ? 'bg-red-500/10 text-red-600 dark:text-red-400' : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'}`}>
                  {data.employee.is_active === false ? 'Inactive' : 'Active'}
                </span>
                {data.employee.phone ? <a href={`tel:${data.employee.phone}`} className="rounded-full bg-muted px-2.5 py-0.5 font-mono text-muted-foreground hover:text-foreground" dir="ltr">{data.employee.phone}</a> : null}
                <span className="text-muted-foreground">{from} → {to}</span>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground mt-0.5">Loading…</p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {(['today', 'week', 'month', 'custom'] as PeriodKey[]).map((k) => (
            <button
              key={k}
              onClick={() => setPeriod(k)}
              className={`h-9 px-3 rounded-lg text-sm font-medium transition-colors ${
                period === k
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted text-muted-foreground hover:text-foreground'
              }`}
            >
              {k === 'today' ? 'Today' : k === 'week' ? 'Week' : k === 'month' ? 'Month' : 'Custom'}
            </button>
          ))}
          <button
            onClick={exportReport}
            disabled={!data}
            className="btn-secondary flex items-center gap-1.5 text-sm h-9"
          >
            <Download size={14} />
            Export CSV
          </button>
        </div>
      </div>

      {period === 'custom' && (
        <div className="flex items-center gap-2 flex-wrap">
          <input
            type="date"
            value={customFrom}
            onChange={(e) => setCustomFrom(e.target.value)}
            className="input-base text-sm h-10"
          />
          <span className="text-xs text-muted-foreground">→</span>
          <input
            type="date"
            value={customTo}
            onChange={(e) => setCustomTo(e.target.value)}
            className="input-base text-sm h-10"
          />
          <button
            onClick={() => from && to && load(from, to)}
            className="btn-primary flex items-center gap-1.5 text-sm h-9"
          >
            <CalendarDays size={14} />
            Apply
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-700 flex items-start gap-2">
          <XCircle size={15} className="flex-shrink-0 mt-0.5" />
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center h-64">
          <Loader2 size={28} className="animate-spin text-primary" />
        </div>
      ) : data ? (
        <>
          <div className="flex flex-col md:flex-row gap-4">
            <div className="bg-card border border-border rounded-2xl p-5 flex-1">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs text-muted-foreground">Performance score</p>
                  <p className="text-4xl font-extrabold text-foreground mt-1">{data.score}<span className="text-lg font-semibold text-muted-foreground">/100</span></p>
                </div>
                <span
                  className={`text-sm font-bold px-3 py-1.5 rounded-full ${
                    data.score >= 75
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                      : data.score >= 60
                        ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                        : 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300'
                  }`}
                >
                  {data.grade}
                </span>
              </div>
              <div className="mt-4 space-y-2">
                {Object.entries(data.category_scores).map(([label, pts]) => {
                  const maxVal = { 'Attendance & Work Hours': 25, Calls: 20, 'Site Visits': 15, 'Follow-up Rate': 15, 'Activity Level': 15, 'Client Contact': 10 }[label] || 15;
                  return (
                    <div key={label}>
                      <div className="flex items-center justify-between text-xs mb-1">
                        <span className="text-muted-foreground">{label}</span>
                        <span className="font-semibold text-foreground">{pts}/{maxVal}</span>
                      </div>
                      <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full rounded-full bg-primary"
                          style={{ width: `${Math.min(100, (pts / maxVal) * 100)}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
              {data.lost_points.length > 0 && (
                <div className="mt-4 pt-3 border-t border-border space-y-1.5">
                  <p className="text-xs font-semibold text-red-600 dark:text-red-400">Deductions</p>
                  {data.lost_points.map((lp, i) => (
                    <p key={i} className="text-xs text-muted-foreground flex items-center justify-between">
                      <span>{lp.reason}</span>
                      <span className="font-semibold text-red-600 dark:text-red-400">-{lp.points}</span>
                    </p>
                  ))}
                </div>
              )}
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-3 gap-3 flex-[2]">
              <StatCard icon={<Users size={14} />} label="Attendance" value={data.summary.days_worked} sub={`${data.summary.work_hours_label} logged`} />
              <StatCard icon={<PhoneCall size={14} />} label="Calls" value={data.summary.calls} sub={data.summary.call_hours_label} />
              <StatCard icon={<MessageCircle size={14} />} label="WhatsApp" value={data.summary.whatsapp} />
              <StatCard icon={<MapPin size={14} />} label="Site Visits" value={data.summary.site_visits} sub={`${data.summary.site_visits_completed} completed`} />
              <StatCard icon={<Users size={14} />} label="Leads" value={data.summary.leads_created} sub={`${data.summary.leads_assigned} assigned`} />
              <StatCard
                icon={<MessageCircle size={14} />}
                label="Leads with no note / call"
                value={data.summary.leads_unworked ?? 0}
                sub={`of ${data.summary.leads_owned_total ?? 0} leads he owns`}
              />
              <StatCard icon={<Bell size={14} />} label="Follow-ups" value={data.summary.followups} sub={`${data.summary.followups_completed} done`} />
              <StatCard icon={<Clock size={14} />} label="Total actions" value={data.summary.actions} sub={`Counted from ${data.summary.actions_basis === 'calls' ? 'calls' : 'written notes'} · ${data.summary.notes ?? 0} notes · ${data.summary.calls} calls · ${data.summary.status_updates ?? 0} stage changes`} />
              <StatCard icon={<Wallet size={14} />} label="Expenses" value={`${data.summary.expenses_total.toLocaleString()}`} />
              <StatCard
                icon={<CheckCircle2 size={14} />}
                label="Verified visits"
                value={`${data.summary.site_visits_verified}/${data.summary.site_visits_completed}`}
              />
            </div>
          </div>

          <div className="sticky top-0 z-10 -mx-1 bg-background/90 px-1 py-2 backdrop-blur">
            <div role="tablist" className="flex items-center gap-1 overflow-x-auto rounded-2xl border border-border bg-card p-1">
              {tabs.map((tb) => {
                const on = tab === tb.key;
                return (
                  <button
                    key={tb.key}
                    role="tab"
                    aria-selected={on}
                    onClick={() => setTab(tb.key)}
                    className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium transition-colors [@media(pointer:coarse)]:min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                      on ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                    }`}
                  >
                    {tb.icon}
                    {tb.label}
                    {tb.count != null && (
                      <span className={`rounded-full px-1.5 text-[11px] font-bold tabular-nums ${on ? 'bg-white/25' : 'bg-muted text-muted-foreground'}`}>{tb.count}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {tab === 'overview' && (
            <div className="bg-card border border-border rounded-2xl p-5">
              <h3 className="text-sm font-semibold text-foreground mb-4">Recent activity</h3>
              {data.timeline.length === 0 ? (
                <EmptyState icon={<CalendarDays size={22} className="text-muted-foreground" />} title="No activity" description="No logged activity for this period." />
              ) : (
                <div className="space-y-3 max-h-[420px] overflow-y-auto pr-1">
                  {data.timeline.slice(0, 30).map((ev, i) => (
                    <div key={`tl-${i}`} className="flex items-start gap-3">
                      <div className="mt-1.5 w-2 h-2 rounded-full bg-primary flex-shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-sm font-medium text-foreground">{ev.label}</p>
                          <span className="text-[11px] text-muted-foreground flex-shrink-0">{fmtDateTime(ev.at)}</span>
                        </div>
                        {ev.detail ? <p className="text-xs text-muted-foreground truncate mt-0.5">{ev.detail}</p> : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'notes' && <NotesTabC employeeId={employeeId} from={from} to={to} />}
          {tab === 'timeline' && <TimelineTab items={data.timeline} />}
          {tab === 'attendance' && <AttendanceTabC rows={data.attendance} />}
          {tab === 'calls' && <CallsTabC rows={data.calls} />}
          {tab === 'visits' && <VisitsTabC rows={data.visits} />}
          {tab === 'leads' && <LeadsTabC rows={data.leads} totalAssigned={data.summary.leads_assigned} />}
          {tab === 'followups' && <FollowupsTabC rows={data.followups} />}
          {tab === 'expenses' && <ExpensesTabC rows={data.expenses} />}
        </>
      ) : (
        <EmptyState
          icon={<UserIcon size={24} className="text-muted-foreground" />}
          title="Report unavailable"
          description="Could not load this employee report."
        />
      )}
    </div>
  );
}
