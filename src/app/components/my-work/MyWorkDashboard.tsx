'use client';
/**
 * "My Work" tab of the Team Leader home: ONLY the leader's own numbers (the "My Team" tab next to it is untouched).
 * Layout: sticky controls (range + refresh) -> 6 KPI cards -> charts -> my day -> needs attention.
 * Every card carries a "Me" badge. One RPC feeds everything; the range lives in the URL.
 */
import React, { useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { AlertTriangle, CalendarClock, CheckCircle2, ChevronRight, Clock, ListChecks, MapPin, RefreshCw } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { useLanguage } from '@/contexts/LanguageContext';
import { STATUS_COLORS } from '@/lib/ui';
import { Card, EmptyState, ErrorState, SectionHeader, Skeleton, useAgo, useFmt } from '../team-home/ui';
import { MyKpis } from './MyKpis';
import { ScopeBadge } from './scope';
import { DASH_RANGES, type DashRange, type TaskLead, useMyDashboard, useRangeState } from './useMyDashboard';

const MyCharts = dynamic(() => import('./MyCharts'), {
  ssr: false,
  loading: () => (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      <Skeleton className="h-[320px] rounded-[14px] lg:col-span-8" />
      <Skeleton className="h-[320px] rounded-[14px] lg:col-span-4" />
    </div>
  ),
});
const AttendanceSelfCard = dynamic(() => import('@/components/AttendanceSelfCard'));

function StageChip({ s }: { s?: string | null }) {
  if (!s) return null;
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_COLORS[s] || 'bg-muted text-muted-foreground'}`}>{s}</span>;
}

function LeadRow({ lead, right }: { lead: TaskLead; right?: React.ReactNode }) {
  return (
    <li>
      <Link
        href={`/leads/${lead.lead_id}`}
        className="flex min-h-[48px] items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-black/[0.03] focus:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 dark:hover:bg-zinc-800/60"
      >
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground" dir="auto">
            {lead.name || '—'}
          </p>
          <div className="mt-0.5 flex flex-wrap items-center gap-2">
            <StageChip s={lead.stage} />
          </div>
        </div>
        {right ? <div className="shrink-0 text-end text-xs text-muted-foreground">{right}</div> : null}
        <ChevronRight size={16} className="shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
      </Link>
    </li>
  );
}

function ListCard({
  title,
  count,
  tone,
  icon: Icon,
  empty,
  href,
  hrefLabel,
  children,
}: {
  title: string;
  count: number;
  tone?: 'red' | 'normal';
  icon: typeof Clock;
  empty: string;
  href?: string;
  hrefLabel?: string;
  children: React.ReactNode;
}) {
  const fmt = useFmt();
  return (
    <Card className="flex h-full flex-col gap-3 p-4 sm:p-5">
      <SectionHeader
        title={title}
        action={
          <span className="flex items-center gap-2">
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums ${
                tone === 'red' && count > 0 ? 'bg-red-500/10 text-red-600 dark:text-red-400' : 'bg-black/[0.06] text-foreground dark:bg-zinc-800'
              }`}
            >
              {fmt(count)}
            </span>
            <ScopeBadge />
          </span>
        }
      />
      {count === 0 ? <EmptyState icon={Icon} text={empty} /> : <ul className="-mx-2 flex flex-col">{children}</ul>}
      {href && count > 0 && (
        <Link href={href} className="mt-auto inline-flex min-h-[44px] items-center gap-1 text-xs font-semibold text-lime-700 hover:underline dark:text-lime-400">
          {hrefLabel} <ChevronRight size={13} className="rtl:rotate-180" aria-hidden />
        </Link>
      )}
    </Card>
  );
}

export default function MyWorkDashboard() {
  const { t } = useLanguage();
  const { profile } = useAuth();
  const fmt = useFmt();
  const ago = useAgo();
  const myName = encodeURIComponent(String(profile?.full_name || ''));
  const { range, from, to, setRange } = useRangeState();
  const [token, setToken] = useState(0);
  const [cFrom, setCFrom] = useState('');
  const [cTo, setCTo] = useState('');
  const dash = useMyDashboard(from, to, token);
  const data = dash.data;
  const refreshing = dash.loading && !!data;

  const rangeLabel: Record<DashRange, string> = {
    today: t('mw.range.today'),
    '7d': t('mw.range.7d'),
    '30d': t('mw.range.30d'),
    month: t('mw.range.month'),
    custom: t('mw.range.custom'),
  };
  const customReady = /^\d{4}-\d{2}-\d{2}$/.test(cFrom) && /^\d{4}-\d{2}-\d{2}$/.test(cTo);
  const now = data?.kpis.now;

  return (
    <div className="flex flex-col gap-5">
      {/* Sticky controls */}
      <div className="sticky top-0 z-20 -mx-1 flex flex-col gap-2 bg-background/85 px-1 py-2 backdrop-blur">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-base font-bold text-foreground">{t('mw.title')}</h2>
            <ScopeBadge />
          </div>
          <button
            type="button"
            onClick={() => setToken((x) => x + 1)}
            disabled={dash.loading}
            aria-label={t('mw.refresh')}
            title={t('mw.refresh')}
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-black/[0.07] bg-white text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 disabled:opacity-60 dark:border-zinc-800 dark:bg-zinc-900"
          >
            <RefreshCw size={16} className={dash.loading ? 'animate-spin' : ''} aria-hidden />
          </button>
        </div>
        <div role="group" aria-label={t('mw.range.label')} className="flex gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none]">
          {DASH_RANGES.map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={range === r}
              onClick={() => (r === 'custom' ? setRange('custom', cFrom || from, cTo || to) : setRange(r))}
              className={`inline-flex min-h-[44px] shrink-0 items-center rounded-xl px-4 text-sm font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 ${
                range === r
                  ? 'bg-lime-400 text-zinc-900 shadow-sm'
                  : 'border border-black/[0.07] bg-white text-zinc-600 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300'
              }`}
            >
              {rangeLabel[r]}
            </button>
          ))}
        </div>
        {range === 'custom' && (
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
              {t('mw.range.from')}
              <input type="date" value={cFrom || from} max={data?.meta.today} onChange={(e) => setCFrom(e.target.value)} className="h-11 rounded-xl border border-black/[0.07] bg-white px-3 text-sm text-foreground dark:border-zinc-800 dark:bg-zinc-900" />
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
              {t('mw.range.to')}
              <input type="date" value={cTo || to} max={data?.meta.today} onChange={(e) => setCTo(e.target.value)} className="h-11 rounded-xl border border-black/[0.07] bg-white px-3 text-sm text-foreground dark:border-zinc-800 dark:bg-zinc-900" />
            </label>
            <button
              type="button"
              disabled={!(cFrom || from) || !(cTo || to)}
              onClick={() => setRange('custom', cFrom || from, cTo || to)}
              className="h-11 rounded-xl bg-lime-400 px-4 text-sm font-semibold text-zinc-900 disabled:opacity-50"
            >
              {t('mw.range.apply')}
            </button>
          </div>
        )}
        <p className="truncate text-[11px] text-muted-foreground" aria-live="polite">
          {data ? t('mw.caption', { from: data.meta.from, to: data.meta.to, pfrom: data.meta.prev_from, pto: data.meta.prev_to }) : ' '}
          {refreshing ? ' · …' : ''}
        </p>
      </div>

      {data?.meta.is_friday && (
        <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-700 dark:text-amber-300">{t('mw.friday')}</p>
      )}

      <MyKpis data={data} loading={dash.loading} error={dash.error} onRetry={dash.reload} />

      <MyCharts data={data} loading={dash.loading} error={dash.error} onRetry={dash.reload} />

      {/* My day */}
      <section aria-label={t('mw.day.title')} className="flex flex-col gap-3">
        <h2 className="border-b border-black/5 pb-2 text-base font-semibold text-foreground dark:border-white/5">{t('mw.day.title')}</h2>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-8">
            {dash.loading && !data ? (
              <Skeleton className="h-[260px] rounded-[14px]" />
            ) : dash.error && !data ? (
              <Card>
                <ErrorState onRetry={dash.reload} />
              </Card>
            ) : (
              <ListCard
                title={t('mw.day.followups')}
                count={now?.fu_due_today ?? 0}
                icon={CalendarClock}
                empty={t('mw.day.none')}
                href="/follow-ups?tab=today"
                hrefLabel={t('mw.day.open')}
              >
                {(data?.tasks.due_today || []).map((l) => (
                  <LeadRow key={l.lead_id} lead={l} right={l.due_time || ''} />
                ))}
              </ListCard>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-4 lg:col-span-4">
            <AttendanceSelfCard />
            {data && data.attention.visits_today.length > 0 && (
              <Card className="flex flex-col gap-2 p-4">
                <SectionHeader title={t('mw.day.visits')} action={<ScopeBadge />} />
                <ul className="flex flex-col gap-1.5">
                  {data.attention.visits_today.map((v) => (
                    <li key={v.id} className="flex items-center gap-2 text-sm">
                      <MapPin size={14} className="shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1 truncate" dir="auto">
                        {v.lead_name || '—'}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {new Date(v.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
          </div>
        </div>
      </section>

      {/* Needs attention */}
      <section aria-label={t('mw.attn.title')} className="flex flex-col gap-3">
        <h2 className="border-b border-black/5 pb-2 text-base font-semibold text-foreground dark:border-white/5">{t('mw.attn.title')}</h2>
        {dash.loading && !data ? (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Skeleton className="h-[220px] rounded-[14px]" />
            <Skeleton className="h-[220px] rounded-[14px]" />
          </div>
        ) : data ? (
          <>
            {(now?.fu_overdue ?? 0) === 0 && (now?.untouched ?? 0) === 0 && (
              <Card>
                <EmptyState icon={CheckCircle2} text={t('mw.attn.allClear')} />
              </Card>
            )}
            {((now?.fu_overdue ?? 0) > 0 || (now?.untouched ?? 0) > 0) && (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <ListCard
                  title={t('mw.attn.overdue')}
                  count={now?.fu_overdue ?? 0}
                  tone="red"
                  icon={AlertTriangle}
                  empty={t('mw.attn.allClear')}
                  href="/follow-ups?tab=overdue"
                  hrefLabel={t('mw.attn.seeAll')}
                >
                  {data.tasks.overdue_top.map((l) => (
                    <LeadRow key={l.lead_id} lead={l} right={<span className="font-semibold text-red-500">{t('mw.attn.late', { n: fmt(l.days_late || 0) })}</span>} />
                  ))}
                </ListCard>
                <ListCard title={t('mw.attn.untouched')} count={now?.untouched ?? 0} icon={ListChecks} empty={t('mw.attn.allClear')} href={`/leads-management?actionTaken=no-action&agent=${myName}`} hrefLabel={t('mw.attn.seeAll')}>
                  {data.attention.untouched_top.map((l) => (
                    <LeadRow key={l.lead_id} lead={l} right={l.since ? ago(l.since) : ''} />
                  ))}
                </ListCard>
              </div>
            )}
          </>
        ) : null}
      </section>
    </div>
  );
}
