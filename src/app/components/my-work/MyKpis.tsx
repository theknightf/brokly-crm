'use client';
import React from 'react';
import { Area, AreaChart, ResponsiveContainer } from 'recharts';
import { ArrowDownRight, ArrowUpRight, CalendarCheck, Handshake, Minus, PhoneCall, UserCheck, Zap } from 'lucide-react';
import { useLanguage } from '@/contexts/LanguageContext';
import { CARD, ErrorState, Skeleton, useFmt } from '../team-home/ui';
import { ScopeBadge } from './scope';
import type { Kpi, MyDashboard, SeriesPoint } from './useMyDashboard';

function Delta({ cur, prev }: { cur: number; prev: number }) {
  const { t } = useLanguage();
  const title = t('mw.kpi.vsPrev');
  if (cur === 0 && prev === 0) {
    return (
      <span className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground" title={title}>
        <Minus size={12} aria-hidden /> —
      </span>
    );
  }
  if (prev === 0) {
    return (
      <span className="inline-flex items-center gap-0.5 text-[11px] font-medium text-lime-600 dark:text-lime-400" title={title}>
        <ArrowUpRight size={12} aria-hidden className="rtl:-scale-x-100" /> {t('mw.kpi.new')}
      </span>
    );
  }
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct === 0) {
    return (
      <span className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground" title={title}>
        <Minus size={12} aria-hidden /> 0%
      </span>
    );
  }
  const up = pct > 0;
  return (
    <span
      className={`inline-flex items-center gap-0.5 text-[11px] font-medium tabular-nums ${up ? 'text-lime-600 dark:text-lime-400' : 'text-red-500 dark:text-red-400'}`}
      title={title}
    >
      {up ? <ArrowUpRight size={12} aria-hidden className="rtl:-scale-x-100" /> : <ArrowDownRight size={12} aria-hidden className="rtl:-scale-x-100" />}
      {up ? '+' : ''}
      {pct}%
    </span>
  );
}

function Spark({ data, keyName }: { data: SeriesPoint[]; keyName: 'calls' | 'actions' }) {
  if (data.length < 2 || data.every((d) => d[keyName] === 0)) return <div className="h-8" aria-hidden />;
  return (
    <div className="h-8" aria-hidden>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 2, right: 0, bottom: 0, left: 0 }}>
          <Area type="monotone" dataKey={keyName} stroke="#84cc16" fill="#84cc16" fillOpacity={0.18} strokeWidth={1.6} isAnimationActive={false} dot={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

function KpiCard({
  icon: Icon,
  label,
  value,
  cur,
  prev,
  sub,
  subTone,
  spark,
}: {
  icon: typeof PhoneCall;
  label: string;
  value: number;
  cur: number;
  prev: number;
  sub?: string;
  subTone?: 'red' | 'muted';
  spark?: React.ReactNode;
}) {
  const fmt = useFmt();
  return (
    <div className={`${CARD} flex min-h-[148px] flex-col p-3.5 sm:p-4`}>
      <div className="flex items-start justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-lime-400/15 text-lime-700 dark:text-lime-300">
            <Icon size={14} aria-hidden />
          </span>
          <span className="truncate">{label}</span>
        </span>
        <ScopeBadge />
      </div>
      <div className="mt-2 flex items-baseline gap-2">
        <span className="text-[28px] font-extrabold leading-none tabular-nums text-foreground">{fmt(value)}</span>
        <Delta cur={cur} prev={prev} />
      </div>
      <p className={`mt-1 min-h-[16px] text-[11px] ${subTone === 'red' ? 'font-semibold text-red-500 dark:text-red-400' : 'text-muted-foreground'}`}>{sub || ' '}</p>
      <div className="mt-auto">{spark}</div>
    </div>
  );
}

/** Six cards, fixed height (no layout shift). Two columns on a phone, six on a wide screen. */
export function MyKpis({ data, loading, error, onRetry }: { data: MyDashboard | null; loading: boolean; error: boolean; onRetry: () => void }) {
  const { t } = useLanguage();
  const fmt = useFmt();

  if (loading && !data) {
    return (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-[148px] rounded-[14px]" />
        ))}
      </div>
    );
  }
  if (error && !data) {
    return (
      <div className={CARD}>
        <ErrorState onRetry={onRetry} />
      </div>
    );
  }
  if (!data) return null;

  const c: Kpi = data.kpis.cur;
  const p: Kpi = data.kpis.prev;
  const rate = c.calls > 0 ? Math.round((c.answered_calls / c.calls) * 100) : null;
  const sparkOn = data.meta.bucket === 'day';
  const overdue = data.kpis.now.fu_overdue;

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
      <KpiCard
        icon={PhoneCall}
        label={t('mw.kpi.calls')}
        value={c.calls}
        cur={c.calls}
        prev={p.calls}
        sub={rate === null ? undefined : t('mw.kpi.rate', { n: rate })}
        spark={sparkOn ? <Spark data={data.series} keyName="calls" /> : undefined}
      />
      <KpiCard icon={UserCheck} label={t('mw.kpi.reached')} value={c.answered_leads} cur={c.answered_leads} prev={p.answered_leads} sub={t('mw.kpi.received', { n: fmt(c.leads_received) })} />
      <KpiCard
        icon={Zap}
        label={t('mw.kpi.actions')}
        value={c.total_actions}
        cur={c.total_actions}
        prev={p.total_actions}
        sub={data.meta.actions_basis === 'calls' ? t('mw.kpi.basisCalls') : t('mw.kpi.basisNotes')}
        spark={sparkOn ? <Spark data={data.series} keyName="actions" /> : undefined}
      />
      <KpiCard icon={CalendarCheck} label={t('mw.kpi.meetings')} value={c.meetings} cur={c.meetings} prev={p.meetings} />
      <KpiCard icon={Handshake} label={t('mw.kpi.deals')} value={c.deals} cur={c.deals} prev={p.deals} />
      <KpiCard
        icon={UserCheck}
        label={t('mw.kpi.followups')}
        value={c.fu_done}
        cur={c.fu_done}
        prev={p.fu_done}
        sub={overdue > 0 ? t('mw.kpi.overdue', { n: fmt(overdue) }) : undefined}
        subTone={overdue > 0 ? 'red' : 'muted'}
      />
    </div>
  );
}
