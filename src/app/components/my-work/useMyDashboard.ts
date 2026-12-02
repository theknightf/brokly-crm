'use client';
/**
 * Data for the Team Leader's "My Work" dashboard. EVERYTHING here is the leader's OWN numbers: one RPC call
 * (tl_my_dashboard) that derives the person from the session on the server and never accepts a user id.
 * The range lives in the URL (?range=today|7d|30d|month|custom&from=&to=), so a refresh or a shared link keeps it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { cairoToday, shiftDay, useAsync } from '../team-home/useHomeData';

export type DashRange = 'today' | '7d' | '30d' | 'month' | 'custom';
export const DASH_RANGES: DashRange[] = ['today', '7d', '30d', 'month', 'custom'];

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export interface RangeState {
  range: DashRange;
  from: string; // YYYY-MM-DD (Cairo)
  to: string;
}

/** The Cairo calendar window for a range choice. Custom is clamped: never in the future, from <= to. */
export function windowOf(range: DashRange, customFrom?: string, customTo?: string): { from: string; to: string } {
  const today = cairoToday();
  if (range === 'today') return { from: today, to: today };
  if (range === '7d') return { from: shiftDay(today, 6), to: today };
  if (range === '30d') return { from: shiftDay(today, 29), to: today };
  if (range === 'month') return { from: `${today.slice(0, 7)}-01`, to: today };
  let from = ISO.test(customFrom || '') ? (customFrom as string) : today;
  let to = ISO.test(customTo || '') ? (customTo as string) : today;
  if (to > today) to = today;
  if (from > today) from = today;
  if (from > to) [from, to] = [to, from];
  return { from, to };
}

function readUrl(): { range: DashRange; from: string; to: string } {
  if (typeof window === 'undefined') return { range: 'today', from: '', to: '' };
  const p = new URLSearchParams(window.location.search);
  const r = p.get('range') as DashRange | null;
  return { range: r && DASH_RANGES.includes(r) ? r : 'today', from: p.get('from') || '', to: p.get('to') || '' };
}

/** Range state kept in the address bar (no router needed: replaceState keeps the page and its scroll). */
export function useRangeState(): RangeState & { setRange: (r: DashRange, from?: string, to?: string) => void } {
  const [state, setState] = useState<{ range: DashRange; from: string; to: string }>({ range: 'today', from: '', to: '' });
  useEffect(() => setState(readUrl()), []);
  const setRange = useCallback((range: DashRange, from = '', to = '') => {
    setState({ range, from, to });
    const url = new URL(window.location.href);
    if (range === 'today') url.searchParams.delete('range');
    else url.searchParams.set('range', range);
    if (range === 'custom') {
      url.searchParams.set('from', from);
      url.searchParams.set('to', to);
    } else {
      url.searchParams.delete('from');
      url.searchParams.delete('to');
    }
    window.history.replaceState({}, '', url.toString());
  }, []);
  const w = useMemo(() => windowOf(state.range, state.from, state.to), [state]);
  return { range: state.range, from: w.from, to: w.to, setRange };
}

export interface Kpi {
  calls: number;
  answered_calls: number;
  answered_leads: number;
  total_actions: number;
  meetings: number;
  deals: number;
  leads_received: number;
  fu_done: number;
}
export interface SeriesPoint {
  t: string;
  calls: number;
  answered: number;
  actions: number;
}
export interface KeyCount {
  key: string;
  n: number;
}
export interface TaskLead {
  lead_id: string;
  name: string | null;
  stage: string | null;
  due_time?: string | null;
  due_date?: string;
  days_late?: number;
  since?: string;
}
export interface MyDashboard {
  meta: {
    from: string;
    to: string;
    prev_from: string;
    prev_to: string;
    today: string;
    days: number;
    bucket: 'hour' | 'day';
    is_friday: boolean;
    actions_basis: 'calls' | 'notes';
  };
  kpis: { cur: Kpi; prev: Kpi; now: { fu_overdue: number; fu_due_today: number; untouched: number } };
  series: SeriesPoint[];
  status: KeyCount[];
  sources: KeyCount[];
  tasks: { due_today: TaskLead[]; overdue_top: TaskLead[] };
  attention: { untouched_top: TaskLead[]; visits_today: { id: string; lead_name: string | null; at: string; status: string | null }[] };
}

export function useMyDashboard(from: string, to: string, token: number) {
  const supabase = useMemo(() => createClient(), []);
  return useAsync<MyDashboard>(async () => {
    const { data, error } = await supabase.rpc('tl_my_dashboard', { p_from: from, p_to: to, p_untouched_hours: 24, p_top: 8 });
    if (error) throw error;
    return data as MyDashboard;
  }, [supabase, from, to, token]);
}
