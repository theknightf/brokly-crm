'use client';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Loader2, RefreshCw } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { cairoDay } from '@/lib/cairoDate';
import { useUrlParam } from '@/hooks/useUrlParam';

/**
 * Late & Today report, per sales agent.
 * Numbers come from the `late_today_report` RPC, which reads the same `v_open_follow_ups.is_late` definition as the
 * Follow-ups list, its badges and Sales Performance, so all of them always match.
 *   - Late: open follow-ups that are late right now (never-acted assigned lead, past due day, or due time passed).
 *   - Due in range: follow-ups due in the chosen Cairo date range, done vs pending (a pending one may also be late).
 * Admins see every agent (or one); everyone else sees only themselves (enforced in the database).
 */
type Row = {
  user_id: string;
  full_name: string;
  late_count: number;
  today_total: number;
  today_done: number;
  today_pending: number;
};

export default function LateTodayScreen() {
  const today = cairoDay(new Date());
  const [from, setFrom] = useUrlParam<string>('from', today);
  const [to, setTo] = useUrlParam<string>('to', today);
  const [agent, setAgent] = useUrlParam<string>('agent', '');
  const [rows, setRows] = useState<Row[]>([]);
  const [agents, setAgents] = useState<{ id: string; full_name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    createClient()
      .from('user_profiles')
      .select('id, full_name')
      .eq('is_active', true)
      .order('full_name')
      .then(({ data }) => setAgents(((data as any[]) || []).filter((a) => a.full_name)));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const { data, error: err } = await createClient().rpc('late_today_report', {
      p_from: from || today,
      p_to: to || from || today,
      p_agent: agent || null,
    });
    if (err) setError(err.message);
    setRows(((data as Row[]) || []).map((r) => ({ ...r })));
    setLoading(false);
  }, [from, to, agent, today]);

  useEffect(() => {
    void load();
  }, [load]);

  const totals = useMemo(
    () =>
      rows.reduce(
        (t, r) => ({
          late: t.late + r.late_count,
          total: t.total + r.today_total,
          done: t.done + r.today_done,
          pending: t.pending + r.today_pending,
        }),
        { late: 0, total: 0, done: 0, pending: 0 }
      ),
    [rows]
  );

  const rangeLabel = from === to ? (from === today ? 'Today' : from) : `${from} → ${to}`;

  return (
    <div className="space-y-4">
      <Link href="/reports" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft size={14} className="rtl:rotate-180" /> Reports
      </Link>
      <div>
        <h1 className="text-xl font-semibold text-foreground">Late &amp; Today · المتأخر واليوم</h1>
        <p className="text-sm text-muted-foreground">
          Per sales agent. Late is counted right now; &quot;Due&quot; counts follow-ups due in the chosen dates (Cairo time).
        </p>
      </div>

      <div className="dash-card p-3 flex flex-wrap items-end gap-3">
        <div>
          <label className="text-xs text-muted-foreground" htmlFor="lt-from">From</label>
          <input id="lt-from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value || today)} className="input-base h-10 text-sm" />
        </div>
        <div>
          <label className="text-xs text-muted-foreground" htmlFor="lt-to">To</label>
          <input id="lt-to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value || today)} className="input-base h-10 text-sm" />
        </div>
        <div className="min-w-[180px]">
          <label className="text-xs text-muted-foreground" htmlFor="lt-agent">Agent</label>
          <select id="lt-agent" value={agent} onChange={(e) => setAgent(e.target.value)} className="input-base h-10 text-sm">
            <option value="">All agents</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>{a.full_name}</option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={() => {
            setFrom(today);
            setTo(today);
          }}
          className="h-10 rounded-lg border border-border px-3 text-sm hover:bg-muted"
        >
          Today
        </button>
        <button type="button" onClick={() => void load()} className="h-10 rounded-lg border border-border px-3 text-sm hover:bg-muted inline-flex items-center gap-1.5">
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {error && <div className="rounded-lg bg-red-500/10 p-3 text-sm text-red-600">{error}</div>}

      <div className="dash-card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th className="p-3">Agent</th>
              <th className="p-3 text-right">Late now</th>
              <th className="p-3 text-right">Due ({rangeLabel})</th>
              <th className="p-3 text-right">Done</th>
              <th className="p-3 text-right">Pending</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={5} className="p-6 text-center text-muted-foreground">
                  <Loader2 size={16} className="inline animate-spin" /> Loading…
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="p-6 text-center text-muted-foreground">Nothing late and nothing due in these dates.</td>
              </tr>
            ) : (
              rows.map((r) => (
                <tr key={r.user_id} className="border-b border-border/60 last:border-0">
                  <td className="p-3 font-medium text-foreground">{r.full_name}</td>
                  <td className={`p-3 text-right font-semibold ${r.late_count ? 'text-red-600' : 'text-muted-foreground'}`}>{r.late_count}</td>
                  <td className="p-3 text-right">{r.today_total}</td>
                  <td className="p-3 text-right text-emerald-600">{r.today_done}</td>
                  <td className="p-3 text-right text-amber-600">{r.today_pending}</td>
                </tr>
              ))
            )}
          </tbody>
          {!loading && rows.length > 1 && (
            <tfoot>
              <tr className="border-t border-border font-semibold">
                <td className="p-3">Total</td>
                <td className="p-3 text-right text-red-600">{totals.late}</td>
                <td className="p-3 text-right">{totals.total}</td>
                <td className="p-3 text-right text-emerald-600">{totals.done}</td>
                <td className="p-3 text-right text-amber-600">{totals.pending}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Late = assigned lead with no action yet, a follow-up past its day, or due today at a time that has passed with no action
        since. The same rule drives the Follow-ups Late tab and Sales Performance.
      </p>
    </div>
  );
}
