'use client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlarmClock,
  AlertCircle,
  CalendarDays,
  CheckCheck,
  CheckCircle2,
  Clock,
  LayoutList,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  PanelsTopLeft,
  ChevronLeft,
  ChevronRight,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

import Modal from '@/components/ui/Modal';
import StageMultiSelect from '@/components/ui/StageMultiSelect';
import { nextCairoDay } from '@/lib/reportMetrics';
import { isAdminRole } from '@/lib/roles';
import { useAuth } from '@/contexts/AuthContext';
import { usePwaAgentRestriction } from '@/hooks/usePwaAgentRestriction';
import { useFollowUpSync } from '@/hooks/useFollowUpSync';

import { followUpBucket, lateLabel } from '@/lib/followUpBucket';
import PostCallOutcomeModal from '@/app/leads-management/components/PostCallOutcomeModal';
import FollowUpForm from './FollowUpForm';
import FollowUpCockpit from './FollowUpCockpit';
import FollowUpLeadDrawer from './FollowUpLeadDrawer';
import {
  ALL_FOLLOW_UP_TYPES,
  type FollowUp,
  type FollowUpPriority,
  type FollowUpType,
} from './mockFollowUps';
import {
  addDays,
  cairoToday,
  completeFollowUp,
  deleteFollowUp,
  isOpen,
  reopenFollowUp,
  rescheduleFollowUp,
  runMany,
  saveFollowUp,
} from './followUpOps';

/* ───────────────────────────────────────────────────────────────────────────
   Follow-ups page.
   - One data source (GET /api/follow-ups: only live follow-ups + history), refreshed silently in the background.
   - Tabs split by time (Late / Today / Upcoming / All open / Done); filters apply first so every count matches.
   - Two views of the same list: Queue (action cockpit, ordered by momentum) and Table (dense, bulk triage).
   - All writes go through followUpOps, which keeps the lead's follow-up date and the follow-up row in sync.
   ─────────────────────────────────────────────────────────────────────────── */

type Tab = 'overdue' | 'today' | 'upcoming' | 'open' | 'done';
type View = 'queue' | 'table';
type Sort = 'due-asc' | 'due-desc' | 'priority';

interface Filters {
  q: string;
  agent: string;
  stage: string;
  priority: FollowUpPriority | '';
  type: FollowUpType | '';
  from: string;
  to: string;
  sort: Sort;
}

const EMPTY: Filters = {
  q: '',
  agent: '',
  stage: '',
  priority: '',
  type: '',
  from: '',
  to: '',
  sort: 'due-asc',
};
const TABS: Tab[] = ['overdue', 'today', 'upcoming', 'open', 'done'];
const TAB_LABEL: Record<Tab, string> = {
  overdue: 'Late',
  today: 'Today',
  upcoming: 'Upcoming',
  open: 'All open',
  done: 'Done',
};
const PAGE = 40; // render only a page of rows at a time: thousands of rows in the DOM is what made the page laggy

const day = (s?: string | null) => (s || '').slice(0, 10);

function fmtDate(d: string) {
  if (!d) return '—';
  const t = new Date(`${d}T00:00:00`);
  return Number.isNaN(t.getTime())
    ? '—'
    : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
function fmtTime(t?: string | null) {
  if (!t || !t.includes(':')) return '';
  const [h, m] = t.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return '';
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

function readPage() {
  return typeof window === 'undefined'
    ? 1
    : Math.max(
        1,
        Math.min(
          100000,
          parseInt(new URLSearchParams(window.location.search).get('page') || '1', 10) || 1
        )
      );
}
function readUrl(): { tab: Tab; view: View; filters: Filters; openNew: boolean } {
  const out = {
    tab: 'overdue' as Tab,
    view: 'queue' as View,
    filters: { ...EMPTY },
    openNew: false,
  };
  if (typeof window === 'undefined') return out;
  const p = new URLSearchParams(window.location.search);
  const tab = p.get('tab');
  // Older links used ?tab=all / ?tab=completed.
  if (tab === 'all') out.tab = 'open';
  else if (tab === 'completed') out.tab = 'done';
  else if (TABS.includes(tab as Tab)) out.tab = tab as Tab;
  if (p.get('view') === 'table') out.view = 'table';
  out.filters.q = p.get('q') || '';
  out.filters.agent = p.get('agent') || '';
  out.filters.stage = p.get('stage') || '';
  for (const key of ['priority', 'type', 'from', 'to', 'sort'] as const)
    if (p.get(key)) Object.assign(out.filters, { [key]: p.get(key) });
  out.openNew = p.get('new') === '1';
  return out;
}

export default function FollowUpsManagementScreen() {
  const { user, profile } = useAuth();
  const isAdmin = isAdminRole((profile as any)?.role);
  // Installed app + sales agent (the phone app's Workspace): only Late and Today.
  const pwaAgent = usePwaAgentRestriction();
  const visibleTabs: Tab[] = pwaAgent ? ['overdue', 'today'] : TABS;
  const tabLabel = (t: Tab) => (pwaAgent && t === 'overdue' ? 'Late' : TAB_LABEL[t]);

  const initial = useRef(readUrl());
  const [items, setItems] = useState<FollowUp[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(initial.current.tab);
  useEffect(() => {
    if (pwaAgent && tab !== 'overdue' && tab !== 'today') setTab('overdue');
  }, [pwaAgent, tab]);
  const [view, setView] = useState<View>(initial.current.view);
  const [filters, updateFilters] = useState<Filters>(initial.current.filters);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(() => readPage());
  const offset = (page - 1) * PAGE;
  const [expanded, setExpanded] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const setFilters = (change: React.SetStateAction<Filters>) => {
    setPage(1);
    updateFilters(change);
  };
  useEffect(() => {
    const restore = () => {
      const next = readUrl();
      setTab(next.tab);
      setView(next.view);
      updateFilters(next.filters);
      setPage(readPage());
    };
    const shortcut = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !document.querySelector('[role="dialog"]') &&
        !(e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]')
      ) {
        e.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener('popstate', restore);
    window.addEventListener('keydown', shortcut);
    return () => {
      window.removeEventListener('popstate', restore);
      window.removeEventListener('keydown', shortcut);
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [addOpen, setAddOpen] = useState(initial.current.openNew);
  const [editTarget, setEditTarget] = useState<FollowUp | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<FollowUp[] | null>(null);
  const loadedOnce = useRef(false);
  // Call button -> the same post-call popup as the Leads page, then the phone dialer.
  const [callFu, setCallFu] = useState<FollowUp | null>(null);
  const startCall = useCallback((fu: FollowUp) => {
    const phone = fu.leadPhone || fu.contactPhone || '';
    setCallFu(fu);
    const tel = phone.replace(/[^0-9+,]/g, '');
    if (tel) {
      // let React paint the popup before the OS dialer takes the screen
      setTimeout(() => {
        window.location.href = `tel:${tel}`;
      }, 80);
    }
  }, []);
  const callLead = useMemo(
    () =>
      callFu && callFu.leadId
        ? ({
            id: callFu.leadId,
            name: callFu.contactName,
            phone: callFu.leadPhone || callFu.contactPhone || '',
            status: callFu.leadStatus || '',
          } as any)
        : null,
    [callFu]
  );
  const [counts, setCounts] = useState<Record<Tab, number>>({
    overdue: 0,
    today: 0,
    upcoming: 0,
    open: 0,
    done: 0,
  });
  const [agentOptions, setAgentOptions] = useState<{ id: string; name: string }[]>([]);
  const [stageOptions, setStageOptions] = useState<string[]>([]);
  const request = useRef<AbortController | null>(null);
  const lastLoadAt = useRef(0);
  const pageSize = PAGE;
  // Counts and the requested page are evaluated in the same database snapshot.
  const load = useCallback(
    async (force = false) => {
      if (!force && (request.current || Date.now() - lastLoadAt.current < 4000)) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      if (loadedOnce.current) setRefreshing(true);
      else setLoading(true);
      try {
        const params = new URLSearchParams({
          ...filters,
          tab,
          offset: String(offset),
          limit: String(pageSize),
        });
        const response = await fetch('/api/follow-ups?' + params, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Could not load follow-ups');
        const result = await response.json();
        if (controller.signal.aborted) return;
        if (!result.counts || !Array.isArray(result.followUps))
          throw new Error('Invalid follow-up response');
        if (offset && offset >= result.counts[tab]) {
          setPage(Math.max(1, Math.ceil(result.counts[tab] / PAGE)));
          return;
        }
        setItems(result.followUps);
        setCounts(result.counts);
        setAgentOptions(result.agents || []);
        setStageOptions(result.stages || []);
        setError(null);
        loadedOnce.current = true;
        lastLoadAt.current = Date.now();
      } catch (e: any) {
        if (!controller.signal.aborted) setError(e.message || 'Could not load follow-ups.');
      } finally {
        if (request.current === controller) {
          request.current = null;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [tab, filters, offset]
  );
  const reload = useCallback(() => load(true), [load]);
  useEffect(() => {
    setLoading(true);
    setItems([]);
    const timer = setTimeout(reload, filters.q ? 300 : 0);
    return () => {
      clearTimeout(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [reload, filters.q]);
  useFollowUpSync(load);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      timer = setTimeout(
        () => {
          void reload();
          schedule();
        },
        nextCairoDay() - Date.now() + 100
      );
    };
    schedule();
    return () => clearTimeout(timer);
  }, [reload]);

  // Keep tab / view / main filters in the address bar (shareable, survives reload). Drop the one-shot ?new=1.
  useEffect(() => {
    const url = new URL(window.location.href);
    const set = (k: string, v: string, def = '') =>
      v && v !== def ? url.searchParams.set(k, v) : url.searchParams.delete(k);
    set('tab', tab, 'overdue');
    set('view', view, 'queue');
    set('page', String(page), '1');
    for (const k of ['priority', 'type', 'from', 'to', 'sort'] as const)
      set(k, filters[k], EMPTY[k]);
    set('q', filters.q);
    set('agent', filters.agent);
    set('stage', filters.stage);
    url.searchParams.delete('new');
    window.history.replaceState({}, '', url.toString());
  }, [tab, view, filters, page]);

  useEffect(() => {
    setSelected(new Set());
  }, [tab, view, filters, page]);

  const today = cairoToday();

  const rows = items;
  const activeFilters = [
    filters.agent,
    filters.stage,
    filters.priority,
    filters.type,
    filters.from,
    filters.to,
  ].filter(Boolean).length;

  // The lead opens in a side drawer on this page; the list keeps its scroll position and filters.
  const [drawerLeadId, setDrawerLeadId] = useState<string | null>(null);
  const openLead = (leadId: string) => setDrawerLeadId(leadId);
  const closeDrawer = useCallback(() => setDrawerLeadId(null), []);

  /* ── actions ─────────────────────────────────────────────────────────── */
  const act = async (label: string, list: FollowUp[], op: (fu: FollowUp) => Promise<void>) => {
    if (!list.length || busy) return;
    setBusy(true);
    try {
      const { ok, failed } = await runMany(list, op);
      if (ok)
        toast.success(
          list.length === 1 ? label : `${label}: ${ok}${failed ? ` (${failed} failed)` : ''}`
        );
      if (!ok && failed) toast.error('Nothing was changed. Check your permission or connection.');
      setSelected(new Set());
      await load(true);
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (fu: FollowUp) => {
    try {
      await saveFollowUp(fu, { existingId: editTarget?.id, userId: user?.id || '' });
      toast.success(editTarget ? 'Follow-up updated' : 'Follow-up scheduled');
      setAddOpen(false);
      setEditTarget(null);
      await load(true);
    } catch (e: any) {
      toast.error(e?.message || 'Could not save the follow-up');
    }
  };

  const handleRepair = async () => {
    if (repairing) return;
    setRepairing(true);
    try {
      const res = await fetch('/api/follow-ups/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allMissing: true }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j?.error || 'Repair failed');
      toast.success(
        `Repaired: ${j.created || 0} created, ${j.updated || 0} updated, ${j.cancelled || 0} cancelled`
      );
      await load(true);
    } catch (e: any) {
      toast.error(e?.message || 'Repair failed');
    } finally {
      setRepairing(false);
    }
  };

  const selectedRows = rows.filter((r) => selected.has(r.id));
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  /* ── render ──────────────────────────────────────────────────────────── */
  const kpis: { tab: Tab; label: string; icon: React.ReactNode; tone: string }[] = [
    {
      tab: 'overdue',
      label: 'Late',
      icon: <AlertCircle size={17} />,
      tone: 'text-red-500 bg-red-500/10',
    },
    {
      tab: 'today',
      label: 'Due today',
      icon: <Clock size={17} />,
      tone: 'text-amber-600 bg-amber-500/10',
    },
    {
      tab: 'upcoming',
      label: 'Upcoming',
      icon: <CalendarDays size={17} />,
      tone: 'text-sky-600 bg-sky-500/10',
    },
    {
      tab: 'open',
      label: 'All open',
      icon: <LayoutList size={16} />,
      tone: 'bg-muted text-foreground',
    },
    {
      tab: 'done',
      label: 'Done',
      icon: <CheckCircle2 size={17} />,
      tone: 'text-emerald-600 bg-emerald-500/10',
    },
  ];

  const pages = Math.max(1, Math.ceil(counts[tab] / PAGE));
  const navigate = (next: Tab, n: number) => {
    if (next === tab && n === page) return;
    const url = new URL(window.location.href);
    url.searchParams.set('tab', next);
    url.searchParams.set('page', String(n));
    window.history.pushState(null, '', url);
    setTab(next);
    setPage(n);
    top.current?.scrollIntoView({ block: 'start' });
  };
  const pager = (
    <div className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
      <span aria-live="polite">
        {refreshing
          ? 'Updating…'
          : loading
            ? 'Loading…'
            : error
              ? 'Unavailable'
              : counts[tab]
                ? `${offset + 1}–${offset + items.length} of ${counts[tab].toLocaleString('en-US')}`
                : 'No results'}
      </span>
      {pages > 1 && (
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Previous page"
            disabled={page === 1 || loading || refreshing}
            onClick={() => navigate(tab, page - 1)}
            className="grid h-10 w-10 place-items-center rounded-xl border border-border bg-card hover:bg-muted disabled:opacity-40"
          >
            <ChevronLeft size={17} />
          </button>
          <select
            value={page}
            aria-label="Jump to page"
            disabled={loading || refreshing}
            onChange={(e) => navigate(tab, Number(e.target.value))}
            className="h-10 rounded-xl border border-border bg-card px-2 text-foreground"
          >
            {Array.from({ length: pages }, (_, i) => (
              <option key={i} value={i + 1}>
                Page {i + 1}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="Next page"
            disabled={page >= pages || loading || refreshing}
            onClick={() => navigate(tab, page + 1)}
            className="grid h-10 w-10 place-items-center rounded-xl border border-border bg-card hover:bg-muted disabled:opacity-40"
          >
            <ChevronRight size={17} />
          </button>
        </div>
      )}
    </div>
  );
  return (
    <div ref={top} className="mx-auto max-w-7xl scroll-mt-20 space-y-3 pb-10 sm:space-y-4">
      <header className="flex items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Follow-ups</h1>
          <p className="mt-1 text-xs text-muted-foreground sm:text-sm">{fmtDate(today)} · Cairo</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={reload}
            disabled={loading || refreshing}
            aria-label="Refresh"
            title="Refresh"
            className="grid h-11 w-11 place-items-center rounded-xl border border-border bg-card text-muted-foreground hover:text-foreground"
          >
            <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="flex h-11 items-center gap-1 rounded-xl bg-lime-400 px-3 text-sm font-bold text-zinc-950 shadow-sm hover:bg-lime-300 sm:px-5"
          >
            <Plus size={17} /> Schedule
          </button>
        </div>
      </header>
      <nav
        aria-label="Follow-up status"
        className={`grid gap-1 rounded-2xl border border-border bg-card p-1 shadow-sm sm:gap-2 sm:p-2 ${pwaAgent ? 'grid-cols-2' : 'grid-cols-5'}`}
      >
        {visibleTabs.map((t) => {
          const { icon, tone } = kpis.find((k) => k.tab === t)!;
          const active = t === tab;
          return (
            <button
              type="button"
              key={t}
              onClick={() => navigate(t, 1)}
              aria-current={active ? 'page' : undefined}
              className={`flex min-w-0 flex-col items-center gap-1 rounded-xl py-3 transition-colors sm:items-start sm:px-4 ${active ? 'bg-zinc-900 text-white dark:bg-zinc-800' : 'hover:bg-muted'}`}
            >
              <span
                className={`flex items-center gap-2 text-[10px] font-medium sm:text-sm ${active ? 'text-zinc-200' : 'text-muted-foreground'}`}
              >
                <span
                  className={`hidden h-6 w-6 place-items-center rounded-lg md:grid ${active ? 'bg-lime-400 text-zinc-900' : tone}`}
                >
                  {icon}
                </span>
                {tabLabel(t)}
              </span>
              <span
                className={`text-base font-bold tabular-nums tracking-tight sm:text-2xl ${active ? 'text-lime-300' : ''}`}
              >
                {loading || error ? '—' : counts[t].toLocaleString('en-US')}
              </span>
            </button>
          );
        })}
      </nav>
      <section
        className="rounded-2xl border border-border bg-card p-2 shadow-sm sm:p-3"
        aria-label="Find follow-ups"
      >
        <div className="flex items-center gap-1 sm:gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              size={17}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              ref={search}
              type="search"
              className="h-11 w-full rounded-xl bg-muted pl-10 pr-2 text-base outline-none focus:ring-2 focus:ring-lime-500 sm:text-sm"
              placeholder="Search…" title="Search by name, phone or note ( / )"
              value={filters.q}
              onChange={(e) => setFilters((p) => ({ ...p, q: e.target.value }))}
              aria-label="Search follow-ups"
            />
          </div>
          <button
            type="button"
            aria-controls="follow-filters" aria-label="Filters"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className={`flex h-11 items-center gap-2 rounded-xl border border-border px-3 text-sm font-medium ${expanded || activeFilters ? 'bg-muted' : 'hover:bg-muted'}`}
          >
            <SlidersHorizontal size={16} /> <span className="hidden sm:inline">Filters</span> {activeFilters || ''}
          </button>
          {tab !== 'done' && (
            <div className="flex rounded-xl bg-muted p-1" role="group" aria-label="View">
              {(['queue', 'table'] as View[]).map((v) => (
                <button
                  type="button"
                  key={v}
                  aria-label={v === 'queue' ? 'Queue' : 'Table'}
                  aria-pressed={view === v}
                  title={v === 'queue' ? 'Queue' : 'Table'}
                  onClick={() => setView(v)}
                  className={`flex h-9 items-center gap-1.5 rounded-lg px-2 text-xs font-medium sm:px-3 ${view === v ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}
                >
                  {v === 'queue' ? <PanelsTopLeft size={16} /> : <LayoutList size={16} />}
                  <span className="hidden lg:inline">{v === 'queue' ? 'Queue' : 'Table'}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div id="follow-filters" hidden={!expanded}>
          <div className="mt-3 grid grid-cols-2 gap-2 border-t border-border pt-3 md:grid-cols-3 xl:grid-cols-6">
            <select
              className="input-base"
              value={filters.agent}
              onChange={(e) => setFilters((p) => ({ ...p, agent: e.target.value }))}
              aria-label="Agent"
            >
              <option value="">All agents</option>
              {agentOptions.map((a) => (
                <option key={a.id || a.name} value={a.id || a.name}>
                  {a.name}
                </option>
              ))}
            </select>
            <StageMultiSelect
              label="Lead stage"
              value={filters.stage}
              options={stageOptions}
              onChange={(v) => setFilters((p) => ({ ...p, stage: v }))}
            />
            <select
              className="input-base"
              value={filters.priority}
              onChange={(e) =>
                setFilters((p) => ({ ...p, priority: e.target.value as Filters['priority'] }))
              }
              aria-label="Priority"
            >
              <option value="">All priorities</option>
              <option value="High">High</option>
              <option value="Medium">Medium</option>
              <option value="Low">Low</option>
            </select>
            <select
              className="input-base"
              value={filters.type}
              onChange={(e) =>
                setFilters((p) => ({ ...p, type: e.target.value as Filters['type'] }))
              }
              aria-label="Type"
            >
              <option value="">All types</option>
              {ALL_FOLLOW_UP_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <input
              type="date"
              className="input-base"
              value={filters.from}
              max={filters.to || undefined}
              onChange={(e) => setFilters((p) => ({ ...p, from: e.target.value }))}
              aria-label="Next action date from"
              title="Next action date from"
            />
            <input
              type="date"
              className="input-base"
              value={filters.to}
              min={filters.from || undefined}
              onChange={(e) => setFilters((p) => ({ ...p, to: e.target.value }))}
              aria-label="Next action date to"
              title="Next action date to"
            />
          </div>
          {isAdmin && (
            <button
              type="button"
              disabled={repairing}
              onClick={handleRepair}
              className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"
            >
              <Wrench size={14} /> {repairing ? 'Repairing…' : 'Repair missing reminders'}
            </button>
          )}
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {tab !== 'done' && view === 'table' && (
            <select
              className="rounded-md border border-border bg-transparent px-2 py-1 text-xs"
              value={filters.sort}
              onChange={(e) => setFilters((p) => ({ ...p, sort: e.target.value as Sort }))}
              aria-label="Sort"
            >
              <option value="due-asc">Next action: soonest</option>
              <option value="due-desc">Next action: latest</option>
              <option value="priority">Priority</option>
            </select>
          )}
          {(activeFilters > 0 || filters.q) && (
            <button
              type="button"
              onClick={() => setFilters({ ...EMPTY, sort: filters.sort })}
              className="ms-auto inline-flex items-center gap-1 font-semibold text-primary hover:underline"
            >
              <X size={12} /> Clear filters{activeFilters ? ` (${activeFilters})` : ''}
            </button>
          )}
        </div>
      </section>
      {pager}
      {loading ? (
        <div className="space-y-2" aria-busy="true">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="card-base h-24 animate-pulse" />
          ))}
        </div>
      ) : error ? (
        <div className="card-base flex flex-col items-center justify-center py-16 text-center">
          <AlertCircle size={40} className="mb-3 text-red-400" />
          <p className="text-base font-semibold text-foreground">Could not load follow-ups</p>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">{error}</p>
          <button
            type="button"
            onClick={() => void reload()}
            className="btn-secondary mt-4 flex items-center gap-1.5 text-sm"
          >
            <RotateCcw size={14} /> Retry
          </button>
        </div>
      ) : view === 'queue' && tab !== 'done' && rows.length > 0 ? (
        <FollowUpCockpit
          items={rows}
          onChanged={reload}
          onOpenLead={openLead}
          onEdit={(fu) => setEditTarget(fu)}
          onCall={startCall}
        />
      ) : (
        <>
          {/* Bulk bar */}
          {selectedRows.length > 0 && (
            <div className="sticky top-2 z-20 flex flex-wrap items-center gap-2 rounded-xl border border-primary/40 bg-card/95 px-3 py-2 shadow-lg backdrop-blur">
              <span className="text-sm font-semibold tabular-nums">
                {selectedRows.length} selected
              </span>
              <span className="mx-1 h-4 w-px bg-border" />
              {tab === 'done' ? (
                <button
                  disabled={busy}
                  onClick={() => act('Reopened', selectedRows, reopenFollowUp)}
                  className="btn-secondary !py-1.5 text-xs"
                >
                  Reopen
                </button>
              ) : (
                <>
                  <button
                    disabled={busy}
                    onClick={() => act('Done', selectedRows, completeFollowUp)}
                    className="btn-primary !py-1.5 text-xs"
                  >
                    Mark done
                  </button>
                  <button
                    disabled={busy}
                    onClick={() =>
                      act('Moved to tomorrow', selectedRows, (fu) =>
                        rescheduleFollowUp(fu, addDays(today, 1), fu.dueTime || '10:00')
                      )
                    }
                    className="btn-secondary !py-1.5 text-xs"
                  >
                    Tomorrow
                  </button>
                  <button
                    disabled={busy}
                    onClick={() =>
                      act('Moved +3 days', selectedRows, (fu) =>
                        rescheduleFollowUp(fu, addDays(today, 3), fu.dueTime || '10:00')
                      )
                    }
                    className="btn-secondary !py-1.5 text-xs"
                  >
                    +3 days
                  </button>
                </>
              )}
              <button
                disabled={busy}
                onClick={() => setDeleteTargets(selectedRows)}
                className="btn-secondary !py-1.5 text-xs text-red-600"
              >
                Delete
              </button>
              <button
                onClick={() => setSelected(new Set())}
                className="ms-auto text-xs text-muted-foreground hover:text-foreground"
              >
                Clear
              </button>
            </div>
          )}

          {rows.length === 0 ? (
            <div className="card-base flex flex-col items-center justify-center py-16 text-center">
              <CheckCheck size={40} className="mb-3 text-emerald-500 opacity-70" />
              <p className="text-base font-semibold text-foreground">Nothing here</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {activeFilters || filters.q
                  ? 'No follow-up matches these filters.'
                  : `No ${TAB_LABEL[tab].toLowerCase()} follow-ups.`}
              </p>
            </div>
          ) : (
            <div className="card-base overflow-hidden !p-0">
              {/* header (desktop) */}
              <div className="hidden grid-cols-[28px_minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,2fr)_150px] items-center gap-3 border-b border-border bg-muted/40 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground lg:grid">
                <input
                  type="checkbox"
                  aria-label="Select all shown"
                  checked={selectedRows.length > 0 && selectedRows.length === rows.length}
                  onChange={(e) =>
                    setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())
                  }
                />
                <span>Customer</span>
                <span>Stage</span>
                <span>Agent</span>
                <span>Next action date</span>
                <span>Notes</span>
                <span className="text-end">Actions</span>
              </div>
              <ul className="divide-y divide-border">
                {rows.map((fu) => (
                  <Row
                    key={fu.id}
                    fu={fu}
                    today={today}
                    checked={selected.has(fu.id)}
                    busy={busy}
                    onCheck={() => toggle(fu.id)}
                    onOpenLead={openLead}
                    onDone={() => act('Done', [fu], completeFollowUp)}
                    onReopen={() => act('Reopened', [fu], reopenFollowUp)}
                    onTomorrow={() =>
                      act('Moved to tomorrow', [fu], (x) =>
                        rescheduleFollowUp(x, addDays(today, 1), x.dueTime || '10:00')
                      )
                    }
                    onEdit={() => setEditTarget(fu)}
                    onDelete={() => setDeleteTargets([fu])}
                    onCall={() => startCall(fu)}
                  />
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      {!loading && !error && pages > 1 && pager}
      <PostCallOutcomeModal
        lead={callLead}
        open={!!callLead}
        onClose={() => setCallFu(null)}
        onSaved={(lead) => {
          // the follow-up leaves (or is rescheduled): hide it now, then refresh once the server has saved
          setItems((prev) => prev.filter((f) => f.leadId !== lead.id));
          setCallFu(null);
          setTimeout(() => void reload(), 2500);
        }}
      />

      {/* Add / edit */}
      <Modal
        open={addOpen || !!editTarget}
        onClose={() => {
          setAddOpen(false);
          setEditTarget(null);
        }}
        title={editTarget ? 'Edit follow-up' : 'Schedule follow-up'}
        size="lg"
      >
        {(addOpen || editTarget) && (
          <FollowUpForm
            key={editTarget?.id || 'new'}
            initial={editTarget || undefined}
            onSubmit={handleSave}
            onCancel={() => {
              setAddOpen(false);
              setEditTarget(null);
            }}
          />
        )}
      </Modal>

      {/* Delete confirmation */}
      <Modal
        open={!!deleteTargets}
        onClose={() => setDeleteTargets(null)}
        title="Delete follow-up"
        size="sm"
      >
        <div className="space-y-4 p-6">
          <p className="text-sm text-foreground">
            {deleteTargets?.length === 1 ? (
              <>
                Delete the follow-up for <b>{deleteTargets[0].contactName}</b>? The lead itself is
                kept; only its next action date is removed.
              </>
            ) : (
              <>
                Delete <b>{deleteTargets?.length}</b> follow-ups? The leads are kept; only their
                next action dates are removed.
              </>
            )}
          </p>
          <p className="text-xs text-muted-foreground">This cannot be undone.</p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setDeleteTargets(null)}
              className="btn-secondary text-sm"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                const list = deleteTargets || [];
                setDeleteTargets(null);
                await act('Deleted', list, deleteFollowUp);
              }}
              className="btn-danger text-sm"
            >
              Delete
            </button>
          </div>
        </div>
      </Modal>

      {drawerLeadId && (
        <FollowUpLeadDrawer leadId={drawerLeadId} onClose={closeDrawer} onChanged={reload} />
      )}
    </div>
  );
}

/* ── Table row (a card on small screens) ───────────────────────────────── */
function Row({
  fu,
  today,
  checked,
  busy,
  onCheck,
  onOpenLead,
  onDone,
  onReopen,
  onTomorrow,
  onEdit,
  onDelete,
  onCall,
}: {
  fu: FollowUp;
  today: string;
  checked: boolean;
  busy: boolean;
  onCheck: () => void;
  onOpenLead: (id: string) => void;
  onDone: () => void;
  onReopen: () => void;
  onTomorrow: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onCall: () => void;
}) {
  const d = day(fu.dueDate);
  const open = isOpen(fu);
  const late = open && followUpBucket(fu, today) === 'late';
  const lateText = late ? lateLabel(fu, today) : '';
  const phone = fu.leadPhone || fu.contactPhone || '';
  const iconBtn =
    'flex h-8 w-8 items-center justify-center rounded-lg transition-colors disabled:opacity-40';

  return (
    <li
      className={`grid grid-cols-[28px_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 px-3 py-3 lg:grid-cols-[28px_minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,2fr)_150px] lg:items-center ${
        checked ? 'bg-primary/5' : 'hover:bg-muted/40'
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={onCheck}
        aria-label={`Select ${fu.contactName}`}
        className="mt-1 lg:mt-0"
      />

      <div className="min-w-0">
        {fu.leadId ? (
          <button
            type="button"
            onClick={() => onOpenLead(fu.leadId!)}
            className="block max-w-full truncate text-sm font-semibold text-foreground hover:text-primary hover:underline"
          >
            {fu.contactName || 'Lead'}
          </button>
        ) : (
          <span className="block truncate text-sm font-semibold text-foreground">
            {fu.contactName || '—'}
          </span>
        )}
        <span className="block truncate text-xs text-muted-foreground">
          {phone ? (
            fu.leadId ? (
              <button
                type="button"
                onClick={onCall}
                className="hover:text-primary"
                aria-label={`Call ${fu.contactName}`}
              >
                {phone}
              </button>
            ) : (
              <a href={`tel:${phone}`} className="hover:text-primary">
                {phone}
              </a>
            )
          ) : (
            '—'
          )}
          {fu.propertyInterest ? ` · ${fu.propertyInterest}` : ''}
        </span>
      </div>

      {/* on mobile the remaining cells flow under the name */}
      <div className="col-start-2 flex flex-wrap items-center gap-1.5 lg:col-start-auto">
        {fu.leadStatus ? (
          <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">
            {fu.leadStatus}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        )}
        {fu.priority === 'High' && (
          <span className="rounded bg-red-500 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">
            High
          </span>
        )}
      </div>

      <div className="col-start-2 truncate text-xs text-muted-foreground lg:col-start-auto lg:text-sm lg:text-foreground">
        {fu.agent || '—'}
      </div>

      <div
        className={`col-start-2 text-xs lg:col-start-auto ${late ? 'font-semibold text-red-500' : 'text-foreground'}`}
      >
        <span className="inline-flex items-center gap-1">
          <Clock size={11} />
          {d
            ? `${fmtDate(d)} ${fmtTime(fu.dueTime)}`
            : fu.noAction
              ? 'Assigned, no action yet'
              : '—'}
        </span>
        {late && <span className="ms-1 rounded bg-red-500/10 px-1 text-[10px]">{lateText}</span>}
        {fu.status === 'Completed' && (
          <span className="ms-1 rounded bg-emerald-500/10 px-1 text-[10px] text-emerald-600">
            done
          </span>
        )}
      </div>

      <p
        className="col-start-2 line-clamp-2 text-xs text-muted-foreground lg:col-start-auto"
        title={fu.notes || ''}
      >
        {fu.notes || '—'}
      </p>

      <div className="col-start-2 flex items-center gap-0.5 lg:col-start-auto lg:justify-end">
        {open ? (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={onDone}
              title="Mark done"
              aria-label="Mark done"
              className={`${iconBtn} text-emerald-600 hover:bg-emerald-500/10`}
            >
              <CheckCheck size={15} />
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onTomorrow}
              title="Move to tomorrow"
              aria-label="Move to tomorrow"
              className={`${iconBtn} text-muted-foreground hover:bg-muted hover:text-foreground`}
            >
              <AlarmClock size={15} />
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={onReopen}
            title="Reopen"
            aria-label="Reopen"
            className={`${iconBtn} text-muted-foreground hover:bg-muted hover:text-foreground`}
          >
            <RotateCcw size={15} />
          </button>
        )}
        <button
          type="button"
          onClick={onEdit}
          title="Edit"
          aria-label="Edit"
          className={`${iconBtn} text-muted-foreground hover:bg-muted hover:text-foreground`}
        >
          <Pencil size={14} />
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onDelete}
          title="Delete"
          aria-label="Delete"
          className={`${iconBtn} text-muted-foreground hover:bg-red-500/10 hover:text-red-500`}
        >
          <Trash2 size={14} />
        </button>
      </div>
    </li>
  );
}
