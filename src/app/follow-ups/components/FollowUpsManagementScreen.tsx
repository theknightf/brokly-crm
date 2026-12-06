'use client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Plus, RefreshCw, Search, SlidersHorizontal } from 'lucide-react';
import { toast } from 'sonner';

import Modal from '@/components/ui/Modal';
import { isAdminRole } from '@/lib/roles';
import { useAuth } from '@/contexts/AuthContext';
import { useLanguage } from '@/contexts/LanguageContext';
import { usePwaAgentRestriction } from '@/hooks/usePwaAgentRestriction';
import { useFollowUpSync } from '@/hooks/useFollowUpSync';
import { followUpsService } from '@/lib/services/crmService';
import { CARD, ErrorState, Segmented, Skeleton } from '@/app/components/team-home/ui';
import PostCallOutcomeModal from '@/app/leads-management/components/PostCallOutcomeModal';
import FollowUpForm from './FollowUpForm';
import FollowUpCockpit from './FollowUpCockpit';
import FollowUpLeadDrawer from './FollowUpLeadDrawer';
import { ALL_FOLLOW_UP_TYPES, type FollowUp, type FollowUpPriority, type FollowUpType } from './mockFollowUps';
import { cairoToday, deleteFollowUp, isOpen, reopenFollowUp, runMany, saveFollowUp } from './followUpOps';

/* ───────────────────────────────────────────────────────────────────────────
   Follow-ups page.
   - One data source (GET /api/follow-ups: only live follow-ups + history), refreshed silently in the background.
   - Three tabs: To do (late + today), Upcoming, Done. Filters apply first so every count matches.
   - All writes go through followUpOps, which keeps the lead's follow-up date and the follow-up row in sync.
   ─────────────────────────────────────────────────────────────────────────── */

type Tab = 'todo' | 'upcoming' | 'done';

interface Filters {
  q: string;
  agent: string;
  stage: string;
  priority: FollowUpPriority | '';
  type: FollowUpType | '';
  from: string;
  to: string;
}

const EMPTY: Filters = { q: '', agent: '', stage: '', priority: '', type: '', from: '', to: '' };
const PAGE = 50; // render only a page of rows at a time: thousands of rows in the DOM is what made the page laggy

const day = (s?: string | null) => (s || '').slice(0, 10);

function readUrl(): { tab: Tab; filters: Filters; openNew: boolean } {
  const out = { tab: 'todo' as Tab, filters: { ...EMPTY }, openNew: false };
  if (typeof window === 'undefined') return out;
  const p = new URLSearchParams(window.location.search);
  const tab = p.get('tab');
  // Older links: overdue / today / open / all -> To do; completed / done -> Done.
  if (tab === 'overdue' || tab === 'today' || tab === 'open' || tab === 'all') out.tab = 'todo';
  else if (tab === 'completed' || tab === 'done') out.tab = 'done';
  else if (tab === 'upcoming') out.tab = 'upcoming';
  out.filters.q = p.get('q') || '';
  out.filters.agent = p.get('agent') || '';
  out.filters.stage = p.get('stage') || '';
  out.openNew = p.get('new') === '1';
  return out;
}

const byDue = (a: FollowUp, b: FollowUp) =>
  `${day(a.dueDate)} ${a.dueTime || ''}`.localeCompare(`${day(b.dueDate)} ${b.dueTime || ''}`);

export default function FollowUpsManagementScreen() {
  const { user, profile } = useAuth();
  const { t } = useLanguage();
  const isAdmin = isAdminRole((profile as any)?.role);
  // Installed app + sales agent (the phone app's Workspace): only the To do list.
  const pwaAgent = usePwaAgentRestriction();

  const initial = useRef(readUrl());
  const [items, setItems] = useState<FollowUp[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(initial.current.tab);
  useEffect(() => {
    if (pwaAgent && tab !== 'todo') setTab('todo');
  }, [pwaAgent, tab]);
  const [filters, setFilters] = useState<Filters>(initial.current.filters);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [limit, setLimit] = useState(PAGE);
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
  const inflight = useRef<Promise<void> | null>(null);
  const lastLoadAt = useRef(0);

  // First load shows a loader; later refreshes (focus, other tabs' changes, after an action) keep the page in place.
  // Refreshes are coalesced: a window focus + visibility change + the mutation event that follow one click used to fire
  // 3-4 full reloads. A request already running is reused, and an automatic refresh within 4 s of the last one is skipped;
  // `load(true)` (after the user's own action or save) always refreshes.
  const load = useCallback(async (force?: unknown) => {
    if (inflight.current) return inflight.current;
    if (!force && loadedOnce.current && Date.now() - lastLoadAt.current < 4000) return;
    const run = (async () => {
      if (loadedOnce.current) setRefreshing(true);
      else setLoading(true);
      try {
        const data = (await followUpsService.getAll()) as FollowUp[];
        setItems(data || []);
        setError(null);
        loadedOnce.current = true;
      } catch (e: any) {
        const msg = e?.message || 'Could not load follow-ups. Check your connection and retry.';
        if (!loadedOnce.current) setError(msg);
        else toast.error(msg);
      } finally {
        lastLoadAt.current = Date.now();
        setLoading(false);
        setRefreshing(false);
        inflight.current = null;
      }
    })();
    inflight.current = run;
    return run;
  }, []);

  // Explicit refresh (user action, retry, drawer / cockpit changes): never skipped by the coalescing above.
  const reload = useCallback(() => load(true), [load]);

  useEffect(() => {
    void load();
  }, [load]);
  useFollowUpSync(load);

  // Keep tab / main filters in the address bar (shareable, survives reload). Drop the one-shot ?new=1.
  useEffect(() => {
    const url = new URL(window.location.href);
    const set = (k: string, v: string, def = '') => (v && v !== def ? url.searchParams.set(k, v) : url.searchParams.delete(k));
    set('tab', tab, 'todo');
    url.searchParams.delete('view');
    set('q', filters.q);
    set('agent', filters.agent);
    set('stage', filters.stage);
    url.searchParams.delete('new');
    window.history.replaceState({}, '', url.toString());
  }, [tab, filters.q, filters.agent, filters.stage]);

  useEffect(() => {
    setLimit(PAGE);
  }, [tab, filters]);

  const today = cairoToday();

  // 1) filters (counts are computed after this, so they always match what you see)
  const filtered = useMemo(() => {
    const q = filters.q.trim().toLowerCase();
    return items.filter((f) => {
      if (
        q &&
        ![f.contactName, f.contactPhone, f.leadPhone, f.title, f.propertyInterest, f.agent, f.leadStatus, f.notes]
          .some((v) => (v || '').toLowerCase().includes(q))
      )
        return false;
      if (filters.agent && (f.agent || '') !== filters.agent) return false;
      if (filters.stage && (f.leadStatus || '') !== filters.stage) return false;
      if (filters.priority && f.priority !== filters.priority) return false;
      if (filters.type && f.type !== filters.type) return false;
      const d = day(f.dueDate);
      if (filters.from && (!d || d < filters.from)) return false;
      if (filters.to && (!d || d > filters.to)) return false;
      return true;
    });
  }, [items, filters]);

  // 2) buckets + counts (all from `filtered`)
  const buckets = useMemo(() => {
    const late: FollowUp[] = [];
    const todayList: FollowUp[] = [];
    const upcoming: FollowUp[] = [];
    const done: FollowUp[] = [];
    for (const f of filtered) {
      if (f.status === 'Completed') {
        done.push(f);
        continue;
      }
      if (!isOpen(f)) continue;
      const d = day(f.dueDate);
      if (!d) continue;
      if (d < today) late.push(f);
      else if (d === today) todayList.push(f);
      else upcoming.push(f);
    }
    late.sort(byDue);
    todayList.sort(byDue);
    upcoming.sort(byDue);
    done.sort((a, b) => (b.completedAt || '').localeCompare(a.completedAt || '') || byDue(b, a));
    return { late, today: todayList, upcoming, done };
  }, [filtered, today]);

  const counts = {
    late: buckets.late.length,
    today: buckets.today.length,
    upcoming: buckets.upcoming.length,
    done: buckets.done.length,
  };
  const todoCount = counts.late + counts.today;

  // 3) the tab's rows (To do = late, then today)
  const rows = useMemo(() => {
    if (tab === 'todo') return [...buckets.late, ...buckets.today];
    return tab === 'upcoming' ? buckets.upcoming : buckets.done;
  }, [tab, buckets]);

  const agentOptions = useMemo(() => Array.from(new Set(items.map((f) => f.agent).filter(Boolean) as string[])).sort(), [items]);
  const stageOptions = useMemo(() => Array.from(new Set(items.map((f) => f.leadStatus).filter(Boolean) as string[])).sort(), [items]);
  const activeFilters = [filters.agent, filters.stage, filters.priority, filters.type, filters.from, filters.to].filter(Boolean).length;
  const hasFilters = activeFilters > 0 || !!filters.q.trim();
  const clearFilters = useCallback(() => setFilters(EMPTY), []);

  // The lead opens in a side drawer on this page; the list keeps its scroll position and filters.
  const [drawerLeadId, setDrawerLeadId] = useState<string | null>(null);
  const openLead = useCallback((leadId: string) => setDrawerLeadId(leadId), []);
  const closeDrawer = useCallback(() => setDrawerLeadId(null), []);

  /* ── actions ─────────────────────────────────────────────────────────── */
  const act = async (label: string, list: FollowUp[], op: (fu: FollowUp) => Promise<void>) => {
    if (!list.length || busy) return;
    setBusy(true);
    try {
      const { ok, failed } = await runMany(list, op);
      if (ok) toast.success(list.length === 1 ? label : `${label}: ${ok}${failed ? ` (${failed} ✗)` : ''}`);
      if (!ok && failed) toast.error(t('fu.toast.failed'));
      await load(true);
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (fu: FollowUp) => {
    try {
      await saveFollowUp(fu, { existingId: editTarget?.id, userId: user?.id || '' });
      toast.success(editTarget ? t('fu.toast.updated') : t('fu.toast.saved'));
      setAddOpen(false);
      setEditTarget(null);
      await load(true);
    } catch (e: any) {
      toast.error(e?.message || t('fu.toast.failed'));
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
      if (!res.ok) throw new Error(j?.error || t('fu.toast.failed'));
      toast.success(`${t('fu.toast.done')}: +${j.created || 0} / ~${j.updated || 0} / -${j.cancelled || 0}`);
      await load(true);
    } catch (e: any) {
      toast.error(e?.message || t('fu.toast.failed'));
    } finally {
      setRepairing(false);
    }
  };

  const onDelete = useCallback((fu: FollowUp) => setDeleteTargets([fu]), []);
  const onReopen = (fu: FollowUp) => void act(t('fu.toast.reopened'), [fu], reopenFollowUp);
  const onEdit = useCallback((fu: FollowUp) => setEditTarget(fu), []);
  const showMore = useCallback(() => setLimit((l) => l + PAGE), []);

  /* ── render ──────────────────────────────────────────────────────────── */
  const tabOptions: { value: Tab; label: React.ReactNode }[] = [
    { value: 'todo', label: `${t('fu.tab.todo')} ${loading ? '' : todoCount}`.trim() },
    { value: 'upcoming', label: `${t('fu.tab.upcoming')} ${loading ? '' : counts.upcoming}`.trim() },
    { value: 'done', label: t('fu.tab.done') },
  ];

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="page-title">{t('followups.title')}</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">{t('fu.subtitle', { n: todoCount })}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => void reload()}
            disabled={refreshing || loading}
            title={t('fu.refresh')}
            aria-label={t('fu.refresh')}
            className="btn-secondary flex h-9 w-9 items-center justify-center !p-0 disabled:opacity-60"
          >
            <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
          </button>
          <button type="button" onClick={() => setAddOpen(true)} className="btn-primary flex h-9 items-center gap-1.5 text-sm">
            <Plus size={15} /> {t('fu.new')}
          </button>
        </div>
      </div>

      {/* Tabs */}
      {!pwaAgent && (
        <div className="flex flex-wrap items-center gap-3">
          <Segmented value={tab} onChange={setTab} options={tabOptions} label={t('followups.title')} />
          {refreshing && <span className="text-xs text-muted-foreground">{t('fu.updating')}</span>}
        </div>
      )}

      {/* Search + filters */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search size={14} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            className="input-base ps-8"
            placeholder={t('fu.search')}
            value={filters.q}
            onChange={(e) => setFilters((p) => ({ ...p, q: e.target.value }))}
            aria-label={t('fu.search')}
          />
        </div>
        <button
          type="button"
          onClick={() => setFiltersOpen((o) => !o)}
          aria-expanded={filtersOpen}
          className="btn-secondary flex h-10 shrink-0 items-center gap-1.5 text-sm"
        >
          <SlidersHorizontal size={15} aria-hidden />
          <span>{t('fu.filters')}</span>
          {activeFilters > 0 && (
            <span className="rounded-full bg-lime-500 px-1.5 text-[11px] font-bold tabular-nums text-zinc-950">{activeFilters}</span>
          )}
        </button>
      </div>

      {filtersOpen && (
        <div className={`${CARD} p-3`}>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
            {agentOptions.length > 1 && (
              <select className="input-base" value={filters.agent} onChange={(e) => setFilters((p) => ({ ...p, agent: e.target.value }))} aria-label={t('fu.f.agent')}>
                <option value="">{t('fu.f.agent')}</option>
                {agentOptions.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            )}
            <select className="input-base" value={filters.stage} onChange={(e) => setFilters((p) => ({ ...p, stage: e.target.value }))} aria-label={t('fu.f.stage')}>
              <option value="">{t('fu.f.stage')}</option>
              {stageOptions.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <select
              className="input-base"
              value={filters.type}
              onChange={(e) => setFilters((p) => ({ ...p, type: e.target.value as Filters['type'] }))}
              aria-label={t('fu.f.type')}
            >
              <option value="">{t('fu.f.type')}</option>
              {ALL_FOLLOW_UP_TYPES.map((ty) => (
                <option key={ty} value={ty}>
                  {ty}
                </option>
              ))}
            </select>
            <select
              className="input-base"
              value={filters.priority}
              onChange={(e) => setFilters((p) => ({ ...p, priority: e.target.value as Filters['priority'] }))}
              aria-label={t('fu.f.priority')}
            >
              <option value="">{t('fu.f.priority')}</option>
              <option value="High">High</option>
              <option value="Medium">Medium</option>
              <option value="Low">Low</option>
            </select>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="shrink-0">{t('fu.f.from')}</span>
              <input
                type="date"
                className="input-base"
                value={filters.from}
                max={filters.to || undefined}
                onChange={(e) => setFilters((p) => ({ ...p, from: e.target.value }))}
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="shrink-0">{t('fu.f.to')}</span>
              <input
                type="date"
                className="input-base"
                value={filters.to}
                min={filters.from || undefined}
                onChange={(e) => setFilters((p) => ({ ...p, to: e.target.value }))}
              />
            </label>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
            {hasFilters && (
              <button type="button" onClick={clearFilters} className="font-semibold text-primary hover:underline">
                {t('fu.clear')}
              </button>
            )}
            {isAdmin && (
              <button
                type="button"
                onClick={handleRepair}
                disabled={repairing}
                className="ms-auto inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                {repairing && <Loader2 size={12} className="animate-spin" />}
                {t('fu.repair')}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Content */}
      {loading ? (
        <div className="space-y-2" aria-busy="true">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-[92px] rounded-[14px]" />
          ))}
        </div>
      ) : error ? (
        <ErrorState onRetry={() => void reload()} />
      ) : (
        <FollowUpCockpit
          items={rows}
          mode={tab}
          today={today}
          isAdmin={isAdmin}
          limit={limit}
          onShowMore={showMore}
          onChanged={reload}
          onOpenLead={openLead}
          onEdit={onEdit}
          onCall={startCall}
          onDelete={onDelete}
          onReopen={onReopen}
          hasFilters={hasFilters}
          onClearFilters={clearFilters}
        />
      )}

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
        title={editTarget ? t('fu.modal.edit') : t('fu.modal.new')}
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
      <Modal open={!!deleteTargets} onClose={() => setDeleteTargets(null)} title={t('fu.del.title')} size="sm">
        <div className="space-y-4 p-6">
          <p className="text-sm text-foreground">
            {deleteTargets?.length === 1
              ? t('fu.del.one', { name: deleteTargets[0].contactName })
              : t('fu.del.many', { n: deleteTargets?.length || 0 })}
          </p>
          <p className="text-xs text-muted-foreground">{t('fu.del.undo')}</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setDeleteTargets(null)} className="btn-secondary text-sm">
              {t('fu.close')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                const list = deleteTargets || [];
                setDeleteTargets(null);
                await act(t('fu.toast.deleted'), list, deleteFollowUp);
              }}
              className="btn-danger text-sm"
            >
              {t('fu.delete')}
            </button>
          </div>
        </div>
      </Modal>

      {drawerLeadId && <FollowUpLeadDrawer leadId={drawerLeadId} onClose={closeDrawer} onChanged={reload} />}
    </div>
  );
}
