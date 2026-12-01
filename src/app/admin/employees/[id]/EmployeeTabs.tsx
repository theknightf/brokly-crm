'use client';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  CalendarDays,
  Check,
  ChevronDown,
  Clock,
  Loader2,
  MapPin,
  MessageCircle,
  PhoneCall,
  Search,
  StickyNote,
  User as UserIcon,
  Users,
  Wallet,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import EmptyState from '@/components/ui/EmptyState';
import { STATUS_COLORS } from '@/lib/ui';

/* ───────────────────────────── helpers ───────────────────────────── */
function fmtTime(iso?: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function fmtDateTime(iso?: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
const dayKey = (iso: string) => new Date(iso).toLocaleDateString('en-CA');
function dayLabel(key: string): string {
  const today = new Date().toLocaleDateString('en-CA');
  const yest = new Date(Date.now() - 86400000).toLocaleDateString('en-CA');
  if (key === today) return 'Today';
  if (key === yest) return 'Yesterday';
  return new Date(`${key}T12:00:00`).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
}
const durationLabel = (a?: string | null, b?: string | null) => {
  if (!a || !b) return '';
  const secs = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
  return `${Math.floor(secs / 3600)}h ${Math.round((secs % 3600) / 60)}m`;
};
const initials = (name?: string | null) =>
  String(name || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();

type Tone = 'green' | 'amber' | 'red' | 'blue' | 'violet' | 'slate';
const TONE: Record<Tone, { dot: string; soft: string }> = {
  green: { dot: 'bg-emerald-500', soft: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' },
  amber: { dot: 'bg-amber-500', soft: 'bg-amber-500/10 text-amber-700 dark:text-amber-300' },
  red: { dot: 'bg-rose-500', soft: 'bg-rose-500/10 text-rose-700 dark:text-rose-300' },
  blue: { dot: 'bg-sky-500', soft: 'bg-sky-500/10 text-sky-700 dark:text-sky-300' },
  violet: { dot: 'bg-violet-500', soft: 'bg-violet-500/10 text-violet-700 dark:text-violet-300' },
  slate: { dot: 'bg-slate-400', soft: 'bg-muted text-muted-foreground' },
};

/* ───────────────────────────── building blocks ───────────────────────────── */
function Section({ title, subtitle, right, children }: { title: string; subtitle?: React.ReactNode; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
        <div className="min-w-0">
          <h3 className="text-[15px] font-bold tracking-tight text-foreground">{title}</h3>
          {subtitle ? <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p> : null}
        </div>
        {right}
      </header>
      {children}
    </section>
  );
}

function Toolbar({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col gap-2.5 border-t border-border bg-muted/30 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">{children}</div>;
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <label className="relative block w-full sm:max-w-xs">
      <Search size={14} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="h-9 w-full rounded-xl border border-border bg-background ps-8 pe-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20"
      />
    </label>
  );
}

function Chips<K extends string>({ value, onChange, options }: { value: K; onChange: (k: K) => void; options: { key: K; label: string; count?: number }[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = o.key === value;
        return (
          <button
            key={o.key}
            type="button"
            onClick={() => onChange(o.key)}
            className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-colors ${
              on ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card text-muted-foreground hover:text-foreground'
            }`}
          >
            {o.label}
            {o.count !== undefined ? (
              <span className={`rounded-full px-1.5 text-[10px] tabular-nums ${on ? 'bg-white/25' : 'bg-muted'}`}>{o.count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function Metrics({ items }: { items: { label: string; value: React.ReactNode; tone?: Tone }[] }) {
  return (
    <div className="grid grid-cols-2 gap-px border-t border-border bg-border sm:grid-cols-4">
      {items.map((m) => (
        <div key={m.label} className="bg-card px-4 py-3">
          <p className="text-[11px] font-medium text-muted-foreground">{m.label}</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-xl font-extrabold tabular-nums text-foreground">
            {m.tone ? <span className={`h-2 w-2 rounded-full ${TONE[m.tone].dot}`} /> : null}
            {m.value}
          </p>
        </div>
      ))}
    </div>
  );
}

function Avatar({ tone = 'slate', children }: { tone?: Tone; children: React.ReactNode }) {
  return <span className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full text-xs font-bold ${TONE[tone].soft}`}>{children}</span>;
}

const Pill = ({ tone = 'slate', children }: { tone?: Tone; children: React.ReactNode }) => (
  <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${TONE[tone].soft}`}>{children}</span>
);

/** Items grouped under sticky day headers, newest day first. */
function DayGroups<T>({ rows, getIso, render }: { rows: T[]; getIso: (r: T) => string | null | undefined; render: (r: T, i: number) => React.ReactNode }) {
  const groups = useMemo(() => {
    const map = new Map<string, T[]>();
    for (const r of rows) {
      const iso = getIso(r);
      const k = iso ? dayKey(iso) : 'unknown';
      if (!map.has(k)) map.set(k, []);
      map.get(k)!.push(r);
    }
    return Array.from(map.entries()).sort((a, b) => (a[0] < b[0] ? 1 : -1));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);
  return (
    <div>
      {groups.map(([k, list]) => (
        <div key={k}>
          <div className="sticky top-0 z-[1] flex items-center justify-between border-y border-border bg-muted/60 px-4 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground backdrop-blur sm:px-5">
            <span>{k === 'unknown' ? 'No date' : dayLabel(k)}</span>
            <span className="tabular-nums">{list.length}</span>
          </div>
          <ul className="divide-y divide-border/70">{list.map((r, i) => render(r, i))}</ul>
        </div>
      ))}
    </div>
  );
}

function ShowMore({ total, shown, onMore }: { total: number; shown: number; onMore: () => void }) {
  if (shown >= total) return null;
  return (
    <button
      type="button"
      onClick={onMore}
      className="flex w-full items-center justify-center gap-1.5 border-t border-border py-3 text-xs font-semibold text-primary transition-colors hover:bg-muted/50"
    >
      <ChevronDown size={14} /> Show more ({total - shown} left)
    </button>
  );
}

function useSlice<T>(rows: T[], step = 60) {
  const [n, setN] = useState(step);
  useEffect(() => setN(step), [rows, step]);
  return { items: rows.slice(0, n), shown: Math.min(n, rows.length), more: () => setN((x) => x + step) };
}

function Empty({ icon, title, description }: { icon: React.ReactNode; title: string; description: string }) {
  return <EmptyState icon={icon} title={title} description={description} />;
}

const NoMatch = () => <div className="px-4 py-10 text-center text-sm text-muted-foreground">Nothing matches your search or filter.</div>;

/* A tappable row: avatar, title, meta line, right-hand status */
function ItemRow({ lead, avatar, title, meta, right, href }: { lead?: boolean; avatar: React.ReactNode; title: React.ReactNode; meta?: React.ReactNode; right?: React.ReactNode; href?: string }) {
  const inner = (
    <div className="flex items-center gap-3 px-4 py-3 sm:px-5">
      {avatar}
      <div className="min-w-0 flex-1">
        <div className={`truncate text-sm font-semibold ${lead ? 'text-primary' : 'text-foreground'}`} dir="auto">
          {title}
        </div>
        {meta ? <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">{meta}</div> : null}
      </div>
      {right ? <div className="flex flex-shrink-0 flex-col items-end gap-1 text-end">{right}</div> : null}
    </div>
  );
  return (
    <li>
      {href ? (
        <a href={href} className="block transition-colors hover:bg-muted/50 focus:outline-none focus-visible:bg-muted/50">
          {inner}
        </a>
      ) : (
        inner
      )}
    </li>
  );
}

/* ───────────────────────────── CALLS ───────────────────────────── */
type CallFilter = 'all' | 'answered' | 'noanswer' | 'notint' | 'wa';
function callKind(c: any): CallFilter {
  if (c.channel === 'WhatsApp') return 'wa';
  const o = String(c.outcome || '').toLowerCase();
  if (/no answer/.test(o)) return 'noanswer';
  if (/not interested|wrong|closed|cancel|low budget/.test(o)) return 'notint';
  return 'answered';
}
const CALL_TONE: Record<CallFilter, Tone> = { all: 'slate', answered: 'green', noanswer: 'amber', notint: 'red', wa: 'green' };

export function CallsTabC({ rows }: { rows: any[] }) {
  const [filter, setFilter] = useState<CallFilter>('all');
  const [q, setQ] = useState('');
  const counts = useMemo(() => {
    const c = { all: rows.length, answered: 0, noanswer: 0, notint: 0, wa: 0 } as Record<CallFilter, number>;
    rows.forEach((r) => (c[callKind(r)] += 1));
    return c;
  }, [rows]);
  const talk = useMemo(() => rows.reduce((s, r) => s + (r.channel === 'WhatsApp' ? 0 : Number(r.duration_seconds) || 0), 0), [rows]);
  const filtered = useMemo(() => {
    const t = q.trim().toLowerCase();
    return rows.filter((r) => (filter === 'all' || callKind(r) === filter) && (!t || `${r.contact_name || ''} ${r.contact_phone || ''} ${r.outcome || ''}`.toLowerCase().includes(t)));
  }, [rows, filter, q]);
  const page = useSlice(filtered);

  if (!rows.length) return <Empty icon={<PhoneCall size={22} className="text-muted-foreground" />} title="No calls" description="No calls or WhatsApp logged for this period." />;
  return (
    <Section title="Calls & WhatsApp" subtitle="Newest first. Tap a row to open the lead.">
      <Metrics
        items={[
          { label: 'Calls', value: counts.all - counts.wa },
          { label: 'Answered', value: counts.answered, tone: 'green' },
          { label: 'No answer', value: counts.noanswer, tone: 'amber' },
          { label: 'Talk time', value: `${Math.floor(talk / 3600)}h ${Math.round((talk % 3600) / 60)}m` },
        ]}
      />
      <Toolbar>
        <Chips
          value={filter}
          onChange={setFilter}
          options={[
            { key: 'all', label: 'All', count: counts.all },
            { key: 'answered', label: 'Answered', count: counts.answered },
            { key: 'noanswer', label: 'No answer', count: counts.noanswer },
            { key: 'notint', label: 'Not interested / wrong', count: counts.notint },
            { key: 'wa', label: 'WhatsApp', count: counts.wa },
          ]}
        />
        <SearchBox value={q} onChange={setQ} placeholder="Search name, phone or outcome" />
      </Toolbar>
      {filtered.length === 0 ? (
        <NoMatch />
      ) : (
        <>
          <DayGroups
            rows={page.items}
            getIso={(c) => c.created_at}
            render={(c, i) => {
              const kind = callKind(c);
              const leadId = c.lead_id || (c.entity_type === 'lead' ? c.entity_id : null);
              const mins = Number(c.duration_seconds) ? Math.max(1, Math.round(Number(c.duration_seconds) / 60)) : 0;
              return (
                <ItemRow
                  key={c.id || i}
                  href={leadId ? `/leads/${leadId}` : undefined}
                  avatar={<Avatar tone={CALL_TONE[kind]}>{kind === 'wa' ? <MessageCircle size={16} /> : <PhoneCall size={16} />}</Avatar>}
                  title={c.contact_name || c.contact_phone || '—'}
                  meta={
                    <>
                      <span>{fmtTime(c.created_at)}</span>
                      {c.contact_phone && c.contact_name ? (
                        <span dir="ltr" className="font-mono">
                          {c.contact_phone}
                        </span>
                      ) : null}
                      {mins ? <span>{mins} min</span> : null}
                    </>
                  }
                  right={c.outcome ? <Pill tone={CALL_TONE[kind]}>{c.outcome}</Pill> : null}
                />
              );
            }}
          />
          <ShowMore total={filtered.length} shown={page.shown} onMore={page.more} />
        </>
      )}
    </Section>
  );
}

/* ───────────────────────────── NOTES ───────────────────────────── */
export interface EmployeeNote {
  id: string;
  leadId: string | null;
  leadName: string | null;
  body: string;
  createdAt: string;
  leadStatus: string | null;
  callOutcome?: string | null;
  stageChange?: { from: string | null; to: string | null } | null;
}

function StageChip({ s }: { s: string | null | undefined }) {
  if (!s) return <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">—</span>;
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_COLORS[s] || 'bg-muted text-muted-foreground'}`}>{s}</span>;
}

function NoteCard({ n, onOpen }: { n: EmployeeNote; onOpen: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const long = n.body.length > 220 || n.body.split('\n').length > 3;
  return (
    <li className="px-4 py-3.5 sm:px-5">
      <div className="flex gap-3">
        <Avatar tone={n.stageChange ? 'violet' : 'slate'}>{n.leadName ? initials(n.leadName) : <StickyNote size={15} />}</Avatar>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <button
              type="button"
              disabled={!n.leadId}
              onClick={() => n.leadId && onOpen(n.leadId)}
              className="truncate text-sm font-semibold text-primary hover:underline disabled:cursor-default disabled:no-underline"
              dir="auto"
            >
              {n.leadName || 'Lead'}
            </button>
            <span className="text-[11px] tabular-nums text-muted-foreground">{fmtTime(n.createdAt)}</span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {n.stageChange ? (
              <>
                <StageChip s={n.stageChange.from} />
                <span className="text-xs text-muted-foreground rtl:rotate-180">→</span>
                <StageChip s={n.stageChange.to} />
              </>
            ) : (
              <>
                <span className="text-[11px] text-muted-foreground">Stage now</span>
                <StageChip s={n.leadStatus} />
              </>
            )}
            {n.callOutcome ? <Pill>Call · {n.callOutcome}</Pill> : null}
          </div>
          <p className={`mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground/90 ${!open && long ? 'line-clamp-3' : ''}`} dir="auto">
            {n.body}
          </p>
          {long ? (
            <button type="button" onClick={() => setOpen((v) => !v)} className="mt-1 text-xs font-semibold text-primary hover:underline">
              {open ? 'Show less' : 'Show more'}
            </button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

type NoteFilter = 'all' | 'stage';

export function NotesTabC({ employeeId, from, to }: { employeeId: string; from: string; to: string }) {
  const router = useRouter();
  const [rows, setRows] = useState<EmployeeNote[] | null>(null);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState<NoteFilter>('all');
  const [q, setQ] = useState('');

  useEffect(() => {
    let alive = true;
    setRows(null);
    setErr('');
    fetch(`/api/employees/${employeeId}/notes?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { cache: 'no-store' })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'Failed to load notes');
        if (alive) setRows(Array.isArray(j.notes) ? j.notes : []);
      })
      .catch((e) => alive && setErr(e?.message || 'Failed to load notes'));
    return () => {
      alive = false;
    };
  }, [employeeId, from, to]);

  const withStage = useMemo(() => (rows || []).filter((r) => r.stageChange).length, [rows]);
  const filtered = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (rows || []).filter((r) => (filter === 'all' || r.stageChange) && (!t || `${r.leadName || ''} ${r.body}`.toLowerCase().includes(t)));
  }, [rows, filter, q]);
  const page = useSlice(filtered, 40);

  if (err) return <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-700">{err}</div>;
  if (!rows)
    return (
      <div className="flex h-40 items-center justify-center">
        <Loader2 size={24} className="animate-spin text-primary" />
      </div>
    );
  if (!rows.length) return <Empty icon={<StickyNote size={22} className="text-muted-foreground" />} title="No notes" description="No notes written in this period." />;

  return (
    <Section title="Notes" subtitle="What was written, and the stage change that came with it. Tap a name to open the lead.">
      <Metrics
        items={[
          { label: 'Notes', value: rows.length },
          { label: 'With stage change', value: withStage, tone: 'blue' },
          { label: 'Clients', value: new Set(rows.map((r) => r.leadId || r.leadName)).size },
          { label: 'Days with notes', value: new Set(rows.map((r) => dayKey(r.createdAt))).size },
        ]}
      />
      <Toolbar>
        <Chips
          value={filter}
          onChange={setFilter}
          options={[
            { key: 'all', label: 'All notes', count: rows.length },
            { key: 'stage', label: 'Changed the stage', count: withStage },
          ]}
        />
        <SearchBox value={q} onChange={setQ} placeholder="Search client or note text" />
      </Toolbar>
      {filtered.length === 0 ? (
        <NoMatch />
      ) : (
        <>
          <DayGroups rows={page.items} getIso={(n) => n.createdAt} render={(n) => <NoteCard key={n.id} n={n} onOpen={(id) => router.push(`/leads/${id}`)} />} />
          <ShowMore total={filtered.length} shown={page.shown} onMore={page.more} />
        </>
      )}
    </Section>
  );
}

/* ───────────────────────────── LEADS ───────────────────────────── */
export function LeadsTabC({ rows, totalAssigned }: { rows: any[]; totalAssigned?: number }) {
  const [stage, setStage] = useState('all');
  const [q, setQ] = useState('');
  const stages = useMemo(() => {
    const m = new Map<string, number>();
    rows.forEach((l) => {
      const s = l.crm_status || l.lead_status || 'No stage';
      m.set(s, (m.get(s) || 0) + 1);
    });
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]);
  }, [rows]);
  const filtered = useMemo(() => {
    const t = q.trim().toLowerCase();
    return rows.filter((l) => {
      const s = l.crm_status || l.lead_status || 'No stage';
      return (stage === 'all' || s === stage) && (!t || `${l.name || ''} ${l.phone || ''}`.toLowerCase().includes(t));
    });
  }, [rows, stage, q]);
  const page = useSlice(filtered);

  if (!rows.length) return <Empty icon={<Users size={22} className="text-muted-foreground" />} title="No leads" description="No leads associated with this employee." />;
  return (
    <Section title="Leads" subtitle={totalAssigned !== undefined && totalAssigned > rows.length ? `Latest ${rows.length} of ${totalAssigned} leads assigned to this employee.` : `${rows.length} leads created by or assigned to this employee.`}>
      <Toolbar>
        <div className="flex max-w-full flex-wrap gap-1.5">
          <Chips
            value={stage}
            onChange={setStage}
            options={[{ key: 'all', label: 'All', count: rows.length }, ...stages.slice(0, 6).map(([s, n]) => ({ key: s, label: s, count: n }))]}
          />
        </div>
        <SearchBox value={q} onChange={setQ} placeholder="Search name or phone" />
      </Toolbar>
      {filtered.length === 0 ? (
        <NoMatch />
      ) : (
        <>
          <ul className="divide-y divide-border/70 border-t border-border">
            {page.items.map((l, i) => {
              const st = l.crm_status || l.lead_status || '';
              return (
                <ItemRow
                  key={l.id || i}
                  href={l.id ? `/leads/${l.id}` : undefined}
                  lead
                  avatar={<Avatar>{initials(l.name)}</Avatar>}
                  title={l.name || '—'}
                  meta={
                    <>
                      {l.phone ? (
                        <span dir="ltr" className="font-mono">
                          {l.phone}
                        </span>
                      ) : null}
                      <span>{fmtDateTime(l.created_at)}</span>
                    </>
                  }
                  right={st ? <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_COLORS[st] || 'bg-muted text-muted-foreground'}`}>{st}</span> : null}
                />
              );
            })}
          </ul>
          <ShowMore total={filtered.length} shown={page.shown} onMore={page.more} />
        </>
      )}
    </Section>
  );
}

/* ───────────────────────────── FOLLOW-UPS ───────────────────────────── */
type FuFilter = 'all' | 'late' | 'today' | 'upcoming' | 'done';
export function FollowupsTabC({ rows }: { rows: any[] }) {
  const today = new Date().toLocaleDateString('en-CA');
  const kindOf = (f: any): FuFilter => {
    const st = f.follow_up_status;
    if (st === 'Completed') return 'done';
    if (st === 'Cancelled') return 'all';
    if (f.due_date && f.due_date < today) return 'late';
    if (f.due_date === today) return 'today';
    return 'upcoming';
  };
  const [filter, setFilter] = useState<FuFilter>('all');
  const visible = useMemo(() => rows.filter((f) => f.follow_up_status !== 'Cancelled'), [rows]);
  const counts = useMemo(() => {
    const c: Record<FuFilter, number> = { all: visible.length, late: 0, today: 0, upcoming: 0, done: 0 };
    visible.forEach((f) => (c[kindOf(f)] += 1));
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);
  const filtered = useMemo(() => visible.filter((f) => filter === 'all' || kindOf(f) === filter), [visible, filter]); // eslint-disable-line react-hooks/exhaustive-deps
  const page = useSlice(filtered);
  const tone: Record<FuFilter, Tone> = { all: 'slate', late: 'red', today: 'amber', upcoming: 'blue', done: 'green' };
  const label: Record<FuFilter, string> = { all: '', late: 'Late', today: 'Today', upcoming: 'Upcoming', done: 'Done' };

  if (!visible.length) return <Empty icon={<Bell size={22} className="text-muted-foreground" />} title="No follow-ups" description="No follow-ups scheduled." />;
  return (
    <Section title="Follow-ups" subtitle="Cancelled follow-ups are hidden.">
      <Metrics
        items={[
          { label: 'Late', value: counts.late, tone: 'red' },
          { label: 'Today', value: counts.today, tone: 'amber' },
          { label: 'Upcoming', value: counts.upcoming, tone: 'blue' },
          { label: 'Done', value: counts.done, tone: 'green' },
        ]}
      />
      <Toolbar>
        <Chips
          value={filter}
          onChange={setFilter}
          options={[
            { key: 'all', label: 'All', count: counts.all },
            { key: 'late', label: 'Late', count: counts.late },
            { key: 'today', label: 'Today', count: counts.today },
            { key: 'upcoming', label: 'Upcoming', count: counts.upcoming },
            { key: 'done', label: 'Done', count: counts.done },
          ]}
        />
      </Toolbar>
      {filtered.length === 0 ? (
        <NoMatch />
      ) : (
        <>
          <ul className="divide-y divide-border/70 border-t border-border">
            {page.items.map((f, i) => {
              const k = kindOf(f);
              return (
                <ItemRow
                  key={f.id || i}
                  href={f.lead_id ? `/leads/${f.lead_id}` : undefined}
                  avatar={<Avatar tone={tone[k]}>{k === 'done' ? <Check size={16} /> : <Bell size={15} />}</Avatar>}
                  title={f.title || '—'}
                  meta={
                    <>
                      <span>Due {f.due_date || '—'}</span>
                      {f.follow_up_type ? <span>{f.follow_up_type}</span> : null}
                      {f.completed_at ? <span>Done {fmtDateTime(f.completed_at)}</span> : null}
                    </>
                  }
                  right={<Pill tone={tone[k]}>{label[k] || f.follow_up_status || '—'}</Pill>}
                />
              );
            })}
          </ul>
          <ShowMore total={filtered.length} shown={page.shown} onMore={page.more} />
        </>
      )}
    </Section>
  );
}

/* ───────────────────────────── ATTENDANCE / VISITS / EXPENSES / TIMELINE ───────────────────────────── */
export function AttendanceTabC({ rows }: { rows: any[] }) {
  if (!rows.length) return <Empty icon={<CalendarDays size={22} className="text-muted-foreground" />} title="No attendance" description="No check-ins logged for this period." />;
  const late = rows.filter((r) => r.is_late).length;
  return (
    <Section title="Attendance" subtitle={`${rows.length} days${late ? ` · ${late} late` : ''}`}>
      <ul className="divide-y divide-border/70 border-t border-border">
        {rows.map((r, i) => {
          const d = durationLabel(r.check_in_time, r.check_out_time);
          return (
            <ItemRow
              key={r.id || i}
              avatar={<Avatar tone={r.is_late ? 'amber' : 'green'}>{r.check_out_time ? <Check size={16} /> : <Clock size={15} />}</Avatar>}
              title={new Date(`${r.attendance_date}T12:00:00`).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' })}
              meta={
                <>
                  <span>In {fmtTime(r.check_in_time)}</span>
                  <span>Out {fmtTime(r.check_out_time)}</span>
                  {r.is_late ? <span className="text-amber-600 dark:text-amber-400">Late{r.delay_minutes ? ` ${r.delay_minutes}m` : ''}</span> : null}
                </>
              }
              right={d ? <Pill tone="blue">{d}</Pill> : <Pill tone="amber">No check-out</Pill>}
            />
          );
        })}
      </ul>
    </Section>
  );
}

export function VisitsTabC({ rows }: { rows: any[] }) {
  if (!rows.length) return <Empty icon={<MapPin size={22} className="text-muted-foreground" />} title="No site visits" description="No site visits recorded for this period." />;
  return (
    <Section title="Site visits" subtitle={`${rows.length} visits`}>
      <DayGroups
        rows={rows}
        getIso={(v) => v.check_in_at}
        render={(v, i) => {
          const d = durationLabel(v.check_in_at, v.check_out_at);
          const done = v.status === 'completed';
          return (
            <ItemRow
              key={v.id || i}
              avatar={<Avatar tone={done ? 'green' : 'violet'}>
                <MapPin size={15} />
              </Avatar>}
              title={v.project_name || v.lead_name || '—'}
              meta={
                <>
                  <span>{fmtTime(v.check_in_at)}</span>
                  {d ? <span>{d}</span> : null}
                  {v.verified || v.within_radius ? <span className="text-emerald-600 dark:text-emerald-400">Verified</span> : v.check_out_at ? <span className="text-rose-500">Not verified</span> : null}
                </>
              }
              right={<Pill tone={done ? 'green' : 'violet'}>{done ? 'Completed' : 'In progress'}</Pill>}
            />
          );
        }}
      />
    </Section>
  );
}

export function ExpensesTabC({ rows }: { rows: any[] }) {
  const total = rows.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  if (!rows.length) return <Empty icon={<Wallet size={22} className="text-muted-foreground" />} title="No expenses" description="No expenses recorded by this employee." />;
  return (
    <Section title="Expenses" subtitle={`${rows.length} items`} right={<span className="rounded-xl bg-primary/10 px-3 py-1.5 text-sm font-extrabold tabular-nums text-primary">Total {total.toLocaleString()}</span>}>
      <ul className="divide-y divide-border/70 border-t border-border">
        {rows.map((e, i) => (
          <ItemRow
            key={e.id || i}
            avatar={<Avatar tone="blue">
              <Wallet size={15} />
            </Avatar>}
            title={e.title || '—'}
            meta={
              <>
                <span>{e.expense_date || fmtDateTime(e.created_at)}</span>
                <span>{e.category || 'Other'}</span>
              </>
            }
            right={<span className="text-sm font-bold tabular-nums text-foreground">{Number(e.amount || 0).toLocaleString()}</span>}
          />
        ))}
      </ul>
    </Section>
  );
}

const TIMELINE_ICON: Record<string, { tone: Tone; icon: React.ReactNode }> = {
  call: { tone: 'green', icon: <PhoneCall size={15} /> },
  site_visit: { tone: 'violet', icon: <MapPin size={15} /> },
  followup: { tone: 'amber', icon: <Bell size={15} /> },
  evaluation: { tone: 'blue', icon: <UserIcon size={15} /> },
};

export function TimelineTab({ items }: { items: any[] }) {
  const page = useSlice(items, 80);
  if (!items.length) return <Empty icon={<CalendarDays size={22} className="text-muted-foreground" />} title="No activity" description="Nothing logged for this period." />;
  return (
    <Section title="Timeline" subtitle="Everything this employee did, newest first.">
      <DayGroups
        rows={page.items}
        getIso={(ev) => ev.at}
        render={(ev, i) => {
          const t = TIMELINE_ICON[ev.type] || { tone: 'slate' as Tone, icon: <Clock size={15} /> };
          return (
            <ItemRow
              key={`tl-${i}`}
              avatar={<Avatar tone={t.tone}>{t.icon}</Avatar>}
              title={ev.label}
              meta={ev.detail ? <span className="truncate">{ev.detail}</span> : null}
              right={<span className="text-[11px] tabular-nums text-muted-foreground">{fmtTime(ev.at)}</span>}
            />
          );
        }}
      />
      <ShowMore total={items.length} shown={page.shown} onMore={page.more} />
    </Section>
  );
}
