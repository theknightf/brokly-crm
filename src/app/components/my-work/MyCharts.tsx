'use client';
import React from 'react';
import { Bar, BarChart, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { BarChart3 } from 'lucide-react';
import { useLanguage } from '@/contexts/LanguageContext';
import { Card, EmptyState, ErrorState, SectionHeader, Skeleton, useFmt } from '../team-home/ui';
import { ScopeBadge } from './scope';
import type { KeyCount, MyDashboard } from './useMyDashboard';

const LIME = '#84cc16';
const SKY = '#0ea5e9';
const AMBER = '#f59e0b';
const GRID = 'rgba(113,113,122,0.18)';

function tickLabel(t: string): string {
  // "2026-11-30" -> "30/11", "14:00" -> "14"
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return `${t.slice(8, 10)}/${t.slice(5, 7)}`;
  if (/^\d{2}:\d{2}$/.test(t)) return t.slice(0, 2);
  return t;
}

function ChartShell({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <Card className="flex h-full flex-col gap-3 p-4 sm:p-5">
      <SectionHeader title={title} subtitle={subtitle} action={<ScopeBadge />} />
      {children}
    </Card>
  );
}

function ActivityChart({ data }: { data: MyDashboard }) {
  const { t, lang } = useLanguage();
  const rtl = lang === 'ar';
  const empty = data.series.every((s) => s.calls === 0 && s.answered === 0 && s.actions === 0);
  return (
    <ChartShell title={t('mw.chart.activity')} subtitle={data.meta.bucket === 'hour' ? t('mw.chart.byHour') : undefined}>
      {empty ? (
        <EmptyState icon={BarChart3} text={t('mw.chart.noData')} />
      ) : (
        <div className="h-[240px] w-full" dir="ltr">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={data.series} margin={{ top: 6, right: 6, bottom: 0, left: -18 }}>
              <CartesianGrid stroke={GRID} vertical={false} />
              <XAxis dataKey="t" tickFormatter={tickLabel} tick={{ fontSize: 11 }} tickLine={false} axisLine={false} reversed={rtl} interval="preserveStartEnd" minTickGap={14} />
              <YAxis allowDecimals={false} tick={{ fontSize: 11 }} tickLine={false} axisLine={false} orientation={rtl ? 'right' : 'left'} width={42} />
              <Tooltip contentStyle={{ borderRadius: 10, fontSize: 12 }} labelFormatter={(l) => tickLabel(String(l))} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="calls" name={t('mw.chart.calls')} fill={LIME} fillOpacity={0.85} radius={[4, 4, 0, 0]} isAnimationActive={false} />
              <Line type="monotone" dataKey="answered" name={t('mw.chart.answered')} stroke={SKY} strokeWidth={2} dot={false} isAnimationActive={false} />
              <Line type="monotone" dataKey="actions" name={t('mw.chart.actions')} stroke={AMBER} strokeWidth={2} dot={false} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </ChartShell>
  );
}

function BarsCard({ title, subtitle, rows, color, empty }: { title: string; subtitle?: string; rows: KeyCount[]; color: string; empty: string }) {
  const { lang } = useLanguage();
  const fmt = useFmt();
  const rtl = lang === 'ar';
  const top = rows.slice(0, 8);
  return (
    <ChartShell title={title} subtitle={subtitle}>
      {top.length === 0 ? (
        <EmptyState icon={BarChart3} text={empty} />
      ) : (
        <div className="w-full" style={{ height: Math.max(120, top.length * 30 + 10) }} dir="ltr">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={top} layout="vertical" margin={{ top: 0, right: 8, bottom: 0, left: 0 }}>
              <XAxis type="number" hide reversed={rtl} />
              <YAxis type="category" dataKey="key" width={104} tick={{ fontSize: 11 }} tickLine={false} axisLine={false} orientation={rtl ? 'right' : 'left'} />
              <Tooltip cursor={{ fill: 'rgba(113,113,122,0.08)' }} contentStyle={{ borderRadius: 10, fontSize: 12 }} formatter={(v) => fmt(Number(v))} />
              <Bar dataKey="n" fill={color} radius={4} barSize={14} isAnimationActive={false} label={{ position: 'right', fontSize: 11, formatter: (v: unknown) => fmt(Number(v)) }} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </ChartShell>
  );
}

export default function MyCharts({ data, loading, error, onRetry }: { data: MyDashboard | null; loading: boolean; error: boolean; onRetry: () => void }) {
  const { t } = useLanguage();
  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Skeleton className="h-[320px] rounded-[14px] lg:col-span-8" />
        <Skeleton className="h-[320px] rounded-[14px] lg:col-span-4" />
      </div>
    );
  }
  if (error && !data) {
    return (
      <Card>
        <ErrorState onRetry={onRetry} />
      </Card>
    );
  }
  if (!data) return null;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-8">
          <ActivityChart data={data} />
        </div>
        <div className="min-w-0 lg:col-span-4">
          <BarsCard title={t('mw.chart.sources')} subtitle={t('mw.chart.sourcesHint')} rows={data.sources} color={SKY} empty={t('mw.chart.noData')} />
        </div>
      </div>
      <BarsCard title={t('mw.chart.status')} subtitle={t('mw.chart.statusHint')} rows={data.status} color={LIME} empty={t('mw.chart.noData')} />
    </div>
  );
}
