'use client';

import { createClient } from '@/lib/supabase/client';
import { fetchAllRows } from '@/lib/supabase/fetchAllRows';
import { summarizeLeads, type AssignmentBatchInput } from '@/lib/assignmentHistory';
import { emitFollowUpsChanged } from '@/lib/followUpEvents';
import { isAdminRole } from '@/lib/roles';
import { applyLeadSearch } from '@/lib/leadSearch';
import { cairoBound } from '@/lib/cairoTime';
import { applyStageFilter } from '@/lib/stageFilter';

export function getLocalTodayDateString(): string {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isFollowUpActive(status?: string | null): boolean {
  const s = String(status || '').trim().toLowerCase();
  return s !== 'completed' && s !== 'cancelled';
}

function isSchemaError(error: any): boolean {
  if (!error) return false;
  if (error.code && typeof error.code === 'string') {
    const errorClass = error.code.substring(0, 2);
    if (errorClass === '42') return true;
    if (errorClass === '23') return false;
    if (errorClass === '08') return true;
    // PostgREST errors (PGRST1xx = filter/parse, PGRST2xx = resource/relation)
    if (/^PGRST/.test(error.code)) return true;
  }
  if (error.message) {
    const schemaErrorPatterns = [
      /relation.*does not exist/i,
      /column.*does not exist/i,
      /function.*does not exist/i,
      /syntax error/i,
      /type.*does not exist/i,
      /could not find a relationship/i,
      /could not find the/i,
    ];
    return schemaErrorPatterns.some((p) => p.test(error.message));
  }
  return false;
}

// ─── CLIENT-SIDE READ CACHE ──────────────────────────────────────────────────
// Dedupes redundant reads (e.g. three dashboard charts calling getSummary) and
// caches expensive GETs for a short TTL. Invalidated on every mutation so
// cached data can never go stale.
const crmCache = new Map<string, { expiresAt: number; value: unknown }>();
const CACHE_TTL_MS = 30_000;

function cachedRead<T>(key: string, factory: () => Promise<T>): Promise<T> {
  const hit = crmCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return Promise.resolve(hit.value as T);
  const p = factory().then((value) => {
    crmCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
    return value;
  });
  return p;
}

function invalidateCache(): void {
  crmCache.clear();
}

let actorScopeCache: {
  expiresAt: number;
  userId: string | null;
  role: string | null;
  memberIds: string[];
} | null = null;

async function getCachedActorScope(supabase: any) {
  if (actorScopeCache && actorScopeCache.expiresAt > Date.now()) {
    return actorScopeCache;
  }
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user ?? (await supabase.auth.getUser())?.data?.user ?? null;
    if (!user) {
      actorScopeCache = { expiresAt: Date.now() + 15_000, userId: null, role: null, memberIds: [] };
      return actorScopeCache;
    }
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('role')
      .eq('id', user.id)
      .maybeSingle();
    const role = profile?.role || null;
    let memberIds = [user.id];
    if (!isAdminRole(role) && (role === 'team_leader' || role === 'Team Lead' || role === 'manager')) {
      const { data: teams } = await supabase.from('teams').select('id').eq('leader_id', user.id);
      const teamIds = (teams || []).map((t: any) => t.id);
      if (teamIds.length > 0) {
        const { data: members } = await supabase
          .from('team_memberships')
          .select('user_id')
          .in('team_id', teamIds);
        if (members && members.length > 0) {
          memberIds = Array.from(new Set([user.id, ...members.map((m: any) => m.user_id)]));
        }
      }
    }
    actorScopeCache = {
      expiresAt: Date.now() + 60_000,
      userId: user.id,
      role,
      memberIds,
    };
    return actorScopeCache;
  } catch {
    return { expiresAt: 0, userId: null, role: null, memberIds: [] };
  }
}

/**
 * Server-side follow-up reconcile (primary sync path). Hits
 * POST /api/follow-ups/sync which runs service-role, so the reminder row is
 * created even when the follow_ups RLS/trigger migrations were never applied.
 * Best-effort — never throws; client syncFromLead remains the fallback.
 */
async function syncLeadFollowUpRow(leadId: string): Promise<void> {
  if (!leadId) return;
  try {
    await fetch('/api/follow-ups/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leadId }),
    });
  } catch {
    /* fallback syncFromLead covers it */
  }
}

/** Best-effort activity_log insert (lead timeline). Never throws. */
async function logActivity(actionType: string, entityType: string, entityId: string, detail = '') {
  try {
    const supabase = createClient();
    // getSession() reads the local session; getUser() would add a network round trip to every logged action.
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user ?? null;
    await supabase.from('activity_log').insert({
      user_id: user?.id ?? undefined,
      action_type: actionType,
      entity_type: entityType,
      entity_id: entityId,
      detail,
    });
  } catch {
    // non-fatal
  }
}

// ─── LEAD ROTATION ───────────────────────────────────────────────────────────
// Admin toggle lives in admin_settings (category "rotation",
// item "rotation_enabled", is_active = on/off). When on, new/imported leads
// without an explicit assignee go to the least-recently-assigned active
// salesperson (DB-backed, respects RLS; counter fallback on read errors).

let rotationStateCache: {
  at: number;
  enabled: boolean;
  agents: { id: string; name: string }[];
} | null = null;

async function getRotationState() {
  if (rotationStateCache && Date.now() - rotationStateCache.at < 30_000) {
    return { enabled: rotationStateCache.enabled, agents: rotationStateCache.agents };
  }
  try {
    const settings = await adminSettingsService.getAll();
    const items = settings['rotation'] || [];
    const enabled = !!items.find((i: any) => i.name === 'rotation_enabled')?.active;
    let agents: { id: string; name: string }[] = [];
    if (enabled) {
      const all = await teamsService.getAssignableUsers();
      agents = (all as any[])
        .filter((u) => u.role !== 'admin' && u.role !== 'owner' && u.role !== 'limited_admin')
        .map((u) => ({ id: u.id, name: u.name }));
    }
    rotationStateCache = { at: Date.now(), enabled, agents };
    return { enabled, agents };
  } catch {
    return { enabled: false, agents: [] };
  }
}

function agentInitials(name: string): string {
  return String(name || '')
    .split(' ')
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

/** Least-recently-assigned ordering of the rotation agents (stable per call). */
async function rotationOrder(): Promise<{ id: string; name: string }[]> {
  const { agents } = await getRotationState();
  if (!agents.length) return [];
  try {
    const supabase = createClient();
    const { data } = await supabase
      .from('leads')
      .select('assigned_to, updated_at')
      .in(
        'assigned_to',
        agents.map((a) => a.id)
      )
      .order('updated_at', { ascending: false })
      .limit(agents.length * 3);
    const latest = new Map<string, number>();
    for (const r of data || []) {
      if (!latest.has(r.assigned_to)) {
        latest.set(r.assigned_to, new Date(r.updated_at || 0).getTime());
      }
    }
    return [...agents].sort((a, b) => (latest.get(a.id) ?? 0) - (latest.get(b.id) ?? 0));
  } catch {
    return [...agents];
  }
}

/**
 * Returns a Map<rowIndex, agent> for rows that should be auto-assigned by
 * rotation (only rows without an explicit assignee). At most one DB round-trip.
 */
async function computeRotationAssignments(
  rows: any[]
): Promise<Map<number, { id: string; name: string }>> {
  const out = new Map<number, { id: string; name: string }>();
  const order = await rotationOrder();
  if (!order.length) return out;
  rows.forEach((row, i) => {
    if (!row.assignedTo && !row.agent) {
      out.set(i, order[i % order.length]);
    }
  });
  return out;
}

// ─── LEADS ───────────────────────────────────────────────────────────────────

/**
 * Pushes "lead assigned" rows into activity_log targeting the assignee so the
 * notification bell can surface them. Non-fatal: a failure here must never
 * undo a successful assignment.
 */
async function pushAssignmentNotifications(
  supabase: any,
  ids: string[],
  assignedTo: string | string[] | null,
  assigneeName?: string
) {
  if (!assignedTo || !ids.length) return;
  const targetUserIds = (Array.isArray(assignedTo) ? assignedTo : [assignedTo]).filter(Boolean);
  if (!targetUserIds.length) return;
  try {
    const { data: leads } = await supabase.from('leads').select('id, name').in('id', ids);
    if (!leads?.length) return;
    const rows: any[] = [];
    for (const uid of targetUserIds) {
      leads.forEach((l: any) => {
        rows.push({
          user_id: uid,
          action_type: 'Lead Assigned',
          entity_type: 'lead',
          entity_id: l.id,
          detail: l.name || 'A lead',
          meta: assigneeName ? JSON.stringify({ by: assigneeName }) : '',
        });
      });
    }
    await supabase.from('activity_log').insert(rows);
    // Also fire a real phone push to each assignee (best-effort).
    for (const uid of targetUserIds) {
      try {
        await fetch(`/api/push/send?target=${encodeURIComponent(uid)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: assigneeName
              ? `${assigneeName} assigned a lead to you`
              : 'New lead assigned to you',
            body:
              ids.length > 1
                ? `${ids.length} leads assigned to you`
                : leads[0]?.name || 'A lead was assigned to you',
            url: '/',
            tag: 'brokly-assignment',
          }),
        });
      } catch {
        // ignore — push is best-effort
      }
    }
  } catch {
    // ignore — notifications are best-effort
  }
}

/**
 * Asks the server to notify the OWNER of each original lead that someone
 * re-added their number (one grouped notification per owner). Silent and
 * best-effort: the user who added the lead never sees anything about it.
 */
async function notifyDuplicateOwners(leadIds: string[]) {
  if (!leadIds.length) return;
  try {
    await fetch('/api/leads/duplicate-notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leadIds }),
    });
  } catch {
    // ignore — notifications are best-effort
  }
}

/**
 * Thrown when a non-admin tries to take a lead another user already holds. The message is
 * deliberately generic: it never names the holder. The attempt is logged by claim_leads().
 */
export class ClaimRejectedError extends Error {
  code = 'CLAIM_REJECTED' as const;
  constructor() {
    super('You are not authorized to take this lead.');
    this.name = 'ClaimRejectedError';
  }
}

/**
 * Runs before a non-admin assigns leads to THEMSELVES. claim_leads() (SECURITY DEFINER)
 * rejects and audit-logs every lead held by someone else. Fails open when the DB function
 * is not installed yet, so assignment never breaks because of a missing migration.
 */
async function guardClaim(supabase: any, leadIds: string[], targetUserIds: string[]) {
  try {
    const scope = await getCachedActorScope(supabase);
    if (!scope.userId || isAdminRole(scope.role) || !targetUserIds.includes(scope.userId)) return;
    const { data, error } = await supabase.rpc('claim_leads', { p_lead_ids: leadIds });
    if (error) return;
    if (data && data.ok === false) throw new ClaimRejectedError();
  } catch (e) {
    if (e instanceof ClaimRejectedError) throw e;
  }
}

/** Thrown when the server reports that the lead already exists (see duplicate_leads). */
export class DuplicateLeadError extends Error {
  code = 'DUPLICATE_LEAD' as const;
  /** The existing lead it matched — only filled for its owner and admins/managers. */
  existing: { id: string; name: string; phone: string; stage: string; owner: string; addedOn: string } | null;
  constructor(existing: DuplicateLeadError['existing'] = null) {
    super('This lead already exists');
    this.name = 'DuplicateLeadError';
    this.existing = existing;
  }
}

/**
 * Server-side duplicate gate. The match + the duplicate_leads record happen in a
 * SECURITY DEFINER function behind /api/leads/check-duplicate, so it works even
 * when this user cannot see the original lead. Returns one flag per lead.
 */
async function checkDuplicatesServer(leads: any[]): Promise<boolean[]> {
  const res = await fetch('/api/leads/check-duplicate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rows: leads.map((l) => ({
        name: l.name,
        phone: l.phone,
        email: l.email,
        source: l.source,
        notes: l.notes,
        project: l.project,
        developer: l.developer,
        location: l.location,
        propertyType: l.propertyType,
        unit: l.unit,
        budgetMin: l.budgetMin,
        budgetMax: l.budgetMax,
        status: l.status,
        agent: l.agent,
      })),
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j?.error || 'Duplicate check failed');
  return Array.isArray(j.duplicates) ? j.duplicates : leads.map(() => false);
}

export interface LeadQueryFilters {
  page?: number;
  pageSize?: number;
  search?: string;
  status?: string;
  source?: string;
  agent?: string;
  project?: string;
  propertyType?: string;
  action?: string;
  contacted?: string;
  actionTaken?: '' | 'today' | 'no-action';
  actionFrom?: string;
  actionTo?: string;
  called?: '' | 'called' | 'not-called';
  calledFrom?: string;
  calledTo?: string;
  recentlyCalledIds?: string[];
  assignedTo?: string;
  /** Next action date before today (Cairo) on a lead that is still open. */
  overdue?: boolean;
  priority?: string;
  /** Date filter on the lead itself: which date ('created' | 'assigned') and an inclusive Cairo-day range. */
  dateField?: '' | 'created' | 'assigned' | 'action';
  dateFrom?: string;
  dateTo?: string;
  /** Text to find inside the lead's notes / note entries / comments. */
  noteSearch?: string;
}

async function applyLeadFilters(
  supabase: any,
  baseQuery: any,
  params: LeadQueryFilters,
  options: { excludeStatus?: boolean } = {}
) {
  let query = baseQuery;
  const {
    search = '',
    status = '',
    source = '',
    agent = '',
    project = '',
    propertyType = '',
    action = '',
    contacted = '',
    actionTaken: rawActionTaken = '' as '' | 'today' | 'no-action',
    actionFrom = '',
    actionTo = '',
    called = '' as '' | 'called' | 'not-called',
    calledFrom = '',
    calledTo = '',
    recentlyCalledIds = [],
    assignedTo = '',
    overdue = false,
    priority = '',
    dateField = '',
    dateFrom = '',
    dateTo = '',
    noteSearch = '',
  } = params || {};

  let actionTaken: '' | 'today' | 'no-action' = rawActionTaken;
  if (!actionTaken && contacted) {
    if (contacted === 'today') actionTaken = 'today';
    else if (contacted === 'not-today') actionTaken = 'no-action';
  }

  // Role-based privacy isolation: only team leaders and admins can see other members' leads (cached)
  try {
    const scope = await getCachedActorScope(supabase);
    if (scope.userId && !isAdminRole(scope.role)) {
      if (scope.role === 'team_leader' || scope.role === 'Team Lead' || scope.role === 'manager') {
        query = query.or(`assigned_to.in.(${scope.memberIds.join(',')}),created_by.in.(${scope.memberIds.join(',')})`);
      } else {
        // is_mine = assigned to me OR one of my lead_assignees (DB computed column), so the
        // URL stays tiny however many leads the user is assigned to.
        query = query.or('is_mine.eq.true');
      }
    }
  } catch {
    // Fall back to DB RLS
  }

  if (assignedTo) {
    try {
      const { data: laRows } = await supabase
        .from('lead_assignees')
        .select('lead_id')
        .eq('user_id', assignedTo);
      const assignedLeadIds = (laRows || []).map((r: any) => r.lead_id);
      if (assignedLeadIds.length > 0) {
        query = query.or(`assigned_to.eq.${assignedTo},id.in.(${assignedLeadIds.join(',')})`);
      } else {
        query = query.eq('assigned_to', assignedTo);
      }
    } catch {
      query = query.eq('assigned_to', assignedTo);
    }
  }

  if (action) {
    let leadIds: string[] = [];
    try {
      const { data: logRows, error: logErr } = await supabase
        .from('activity_log')
        .select('entity_id')
        .eq('entity_type', 'lead')
        .eq('action_type', action);
      if (logErr) {
        if (isSchemaError(logErr)) throw logErr;
        leadIds = [];
      } else {
        leadIds = (logRows || [])
          .map((r: any) => r.entity_id)
          .filter((v: string | null | undefined): v is string => !!v);
      }
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      leadIds = [];
    }
    if (!leadIds.length) {
      return {
        query,
        isFilteredOut: true,
        hasActionFilter: false,
        useFallbackContacted: false,
        fallbackSet: null,
        calledSet: null,
      };
    }
    query = query.in('id', leadIds);
  }

  query = applyLeadSearch(query, search);
  const noteQ = noteSearch.trim().replace(/[\\%_*,()]/g, ' ').trim();
  if (noteQ.length >= 2) {
    // Leads whose own notes, a note entry or a comment contain the text: `note_text` is a computed field
    // (migration 20261207000000), so the filter runs in the database with no cap on the number of matches.
    query = query.ilike('note_text', `%${noteQ}%`);
  }
  if (priority) query = query.eq('priority', priority);
  if (overdue) {
    // Same rule as everywhere else: a next action date before today (Cairo) on an open lead.
    const todayCairo = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
    query = query
      .lt('follow_up_due', todayCairo)
      .not('crm_status', 'in', '("Done Deal","Won","Lost","Cancellation","Not Interested","Duplicate Leads","Wrong Number","Closed Number","Low Budget")');
  }
  if (status && !options.excludeStatus) query = applyStageFilter(query, 'crm_status', status);
  if (source) query = query.eq('source', source);
  if (agent) {
    try {
      // An exact (case-insensitive) name wins, so "aya" never also matches "Maya".
      const exactName = agent.replace(/[\\%_]/g, '');
      const { data: exactUsers } = await supabase
        .from('user_profiles')
        .select('id')
        .ilike('full_name', exactName);
      let userIds = (exactUsers || []).map((u: any) => u.id);
      if (!userIds.length) {
        const { data: matchedUsers } = await supabase
          .from('user_profiles')
          .select('id')
          .ilike('full_name', `%${agent}%`);
        userIds = (matchedUsers || []).map((u: any) => u.id);
      }
      if (userIds.length > 0) {
        // Filter by the REAL owner (assigned_to / co-assignees). The `agent` text column is a
        // stale copy on many leads, so it only counts for leads that have no owner at all.
        const { data: laRows } = await supabase
          .from('lead_assignees')
          .select('lead_id')
          .in('user_id', userIds);
        const extraIds = (laRows || []).map((r: any) => r.lead_id).slice(0, 150);
        const parts = [
          `assigned_to.in.(${userIds.join(',')})`,
          `and(assigned_to.is.null,agent.ilike.%${agent}%)`,
        ];
        if (extraIds.length > 0) parts.push(`id.in.(${extraIds.join(',')})`);
        query = query.or(parts.join(','));
      } else {
        query = query.ilike('agent', `%${agent}%`);
      }
    } catch {
      query = query.ilike('agent', `%${agent}%`);
    }
  }
  if (project) query = query.eq('project', project);
  if (propertyType) query = query.eq('property_type', propertyType);

  if (dateFrom || dateTo) {
    const col = dateField === 'assigned' ? 'assigned_at' : dateField === 'action' ? 'last_real_action_at' : 'created_at';
    if (dateFrom) query = query.gte(col, cairoBound(dateFrom, false));
    if (dateTo) query = query.lte(col, cairoBound(dateTo, true));
  }

  if (Array.isArray(recentlyCalledIds) && recentlyCalledIds.length > 0) {
    query = query.not('id', 'in', `(${recentlyCalledIds.map((id) => `"${id}"`).join(',')})`);
  }

  const hasActionFilter = !!actionTaken || !!actionFrom || !!actionTo;
  let useFallbackContacted = false;
  if (hasActionFilter) {
    try {
      if (actionFrom || actionTo) {
        if (actionFrom) query = query.gte('last_real_action_at', `${actionFrom}T00:00:00.000Z`);
        if (actionTo) query = query.lte('last_real_action_at', `${actionTo}T23:59:59.999Z`);
        if (actionTaken === 'no-action') {
          query = query.is('last_real_action_at', null);
        }
      } else if (actionTaken === 'today') {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        const end = new Date();
        end.setHours(23, 59, 59, 999);
        query = query.gte('last_real_action_at', start.toISOString()).lte('last_real_action_at', end.toISOString());
      } else if (actionTaken === 'no-action') {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        query = query.or(`last_real_action_at.is.null,last_real_action_at.lt.${start.toISOString()}`);
      }
    } catch {
      useFallbackContacted = true;
    }
  }

  let fallbackSet: Set<string> | null = null;
  if (useFallbackContacted) {
    try {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const end = new Date();
      end.setHours(23, 59, 59, 999);
      const startIso = start.toISOString();
      const endIso = end.toISOString();
      const [{ data: todayLogs }, { data: todayFUs }] = await Promise.all([
        supabase.from('call_logs').select('entity_id').eq('entity_type', 'lead').gte('created_at', startIso).lte('created_at', endIso),
        supabase.from('follow_ups').select('lead_id').gte('created_at', startIso).lte('created_at', endIso),
      ]);
      const ids = [
        ...((todayLogs || []).map((r: any) => r.entity_id) as (string | null | undefined)[]),
        ...((todayFUs || []).map((r: any) => r.lead_id) as (string | null | undefined)[]),
      ].filter((v): v is string => !!v);
      fallbackSet = new Set(ids);
      if (actionTaken === 'today' || contacted === 'today') {
        if (!fallbackSet.size) {
          return {
            query,
            isFilteredOut: true,
            hasActionFilter,
            useFallbackContacted,
            fallbackSet,
            calledSet: null,
          };
        }
        query = query.in('id', [...fallbackSet]);
      } else if ((actionTaken === 'no-action' || contacted === 'not-today') && fallbackSet.size) {
        query = query.not('id', 'in', `(${[...fallbackSet].map((id) => `"${id}"`).join(',')})`);
      }
    } catch {
      fallbackSet = new Set<string>();
    }
  }

  const hasCalledFilter = !!called || !!calledFrom || !!calledTo;
  let calledSet: Set<string> | null = null;
  if (hasCalledFilter) {
    try {
      let qLogs: any = supabase.from('call_logs').select('entity_id').eq('entity_type', 'lead');
      if (calledFrom) qLogs = qLogs.gte('created_at', `${calledFrom}T00:00:00.000Z`);
      if (calledTo) qLogs = qLogs.lte('created_at', `${calledTo}T23:59:59.999Z`);
      const { data: callRows } = await qLogs;
      const ids = ((callRows || []).map((r: any) => r.entity_id) as (string | null | undefined)[]).filter((v): v is string => !!v);
      calledSet = new Set(ids);
      if (called === 'called') {
        if (!calledSet.size) {
          return {
            query,
            isFilteredOut: true,
            hasActionFilter,
            useFallbackContacted,
            fallbackSet,
            calledSet,
          };
        }
        query = query.in('id', [...calledSet]);
      } else if (called === 'not-called') {
        if (calledSet.size) query = query.not('id', 'in', `(${[...calledSet].map((id) => `"${id}"`).join(',')})`);
      } else if (calledFrom || calledTo) {
        if (!calledSet.size) {
          return {
            query,
            isFilteredOut: true,
            hasActionFilter,
            useFallbackContacted,
            fallbackSet,
            calledSet,
          };
        }
        query = query.in('id', [...calledSet]);
      }
    } catch {
      calledSet = new Set<string>();
    }
  }

  return {
    query,
    isFilteredOut: false,
    hasActionFilter,
    useFallbackContacted,
    fallbackSet,
    calledSet,
  };
}

export const leadsService = {
  async getAll() {
    const supabase = createClient();
    try {
      let query = supabase
        .from('leads')
        .select('*, assigned_to_profile:user_profiles!leads_assigned_to_fkey(id, full_name), lead_assignees(id, user_id, assigned_at, user_profiles:user_profiles!lead_assignees_user_id_fkey(id, full_name))');

      // Apply role-based query isolation for privacy (cached)
      try {
        const scope = await getCachedActorScope(supabase);
        if (scope.userId && !isAdminRole(scope.role)) {
          if (scope.role === 'team_leader' || scope.role === 'Team Lead' || scope.role === 'manager') {
            query = query.or(`assigned_to.in.(${scope.memberIds.join(',')}),created_by.in.(${scope.memberIds.join(',')})`);
          } else {
            query = query.or('is_mine.eq.true');
          }
        }
      } catch {
        // Fall back to RLS enforcement
      }

      const { data, error } = await query.order('created_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map(rowToLead);
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  /** Single lead by id (used to open a lead's preview from other pages). */
  async getById(id: string) {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('leads')
        .select('*, assigned_to_profile:user_profiles!leads_assigned_to_fkey(id, full_name)')
        .eq('id', id)
        .single();
      if (error) {
        if (isSchemaError(error)) throw error;
        return null;
      }
      const lead = rowToLead(data);
      // Stamp hasBeenCalled for detail view
      try {
        const { data: callRow } = await supabase.from('call_logs').select('id').eq('entity_type', 'lead').eq('entity_id', id).limit(1).maybeSingle();
        (lead as any).hasBeenCalled = !!callRow;
      } catch {}
      return lead;
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return null;
    }
  },

  /** Lightweight lead search by name/phone/email/project/unit (follow-up + reservation lead linking). */
  async search(q: string, limit = 8) {
    const supabase = createClient();
    try {
      const { data, error } = await applyLeadSearch(
        supabase.from('leads').select('id, name, phone, email, property_type, project, unit'),
        q
      )
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map((r: any) => ({
        id: r.id,
        name: r.name || '',
        phone: r.phone || '',
        email: r.email || '',
        propertyType: r.property_type || '',
        project: r.project || '',
        unit: r.unit || '',
      }));
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  async create(lead: any, userId: string) {
    const supabase = createClient();
    // Duplicates (same normalized phone) are saved like any lead; the database moves them to the
    // 'Duplicate Leads' stage and hides them from sales (RLS). The adder sees a normal success.
    // Auto-assignment when the admin rotation toggle is on.
    const rotation = await computeRotationAssignments([lead]);
    const rot = rotation.get(0);
    if (rot) {
      lead.assignedTo = rot.id;
      lead.assignedToName = rot.name;
      lead.agent = rot.name;
      lead.agentInitials = agentInitials(rot.name);
    }

    const rowPayload: any = leadToRow(lead, userId);
    rowPayload.id = rowPayload.id || crypto.randomUUID();

    // No RETURNING: a sales user cannot read back a lead the database flagged as a duplicate,
    // and RETURNING would turn that into an error. Write first, then read it back if visible.
    const { error } = await supabase.from('leads').insert(rowPayload);
    if (error) {
      throw error;
    }
    invalidateCache();
    const { data: visible } = await supabase
      .from('leads')
      .select('*, assigned_to_profile:user_profiles!leads_assigned_to_fkey(id, full_name)')
      .eq('id', rowPayload.id)
      .maybeSingle();
    if (!visible) {
      // The database's duplicate gate stores a lead whose phone already exists in duplicate_leads
      // instead of inserting it. Ask whether that happened (details only for the owner/admins).
      const { data: info } = await supabase.rpc('lead_duplicate_info', { p_lead_id: rowPayload.id });
      if (info?.duplicate) throw new DuplicateLeadError(info.existing || null);
      // Otherwise it was saved but this user cannot read it back: show the normal "added" result.
      return rowToLead({ ...rowPayload, created_at: new Date().toISOString() });
    }
    const data: any = visible;
    // Run side-effects in the background so UI responds immediately.
    const assigneeIds = Array.isArray(lead.assignedToIds) && lead.assignedToIds.length > 0
      ? lead.assignedToIds
      : (data?.assigned_to ? [data.assigned_to] : []);
    if (assigneeIds.length > 0) {
      void leadsService
        .setAssignees(data.id, assigneeIds, lead.agent ? [lead.agent] : undefined)
        .catch(() => undefined);
    }
    void followUpsService.syncFromLead(data).then(() => emitFollowUpsChanged());

    const mapped = rowToLead(data);
    return {
      ...mapped,
      referredToName: lead.referredToName || null,
      referredByName: lead.referredByName || null,
    };
  },

  /**
   * Compares a list of Egyptian mobile numbers against leads this user can
   * already see, so duplicate detection during import respects RLS (a member
   * only "sees" their own assigned/unassigned leade).
   */
  async findDuplicatePhones(phones: string[]) {
    const clean = Array.from(new Set(phones.filter(Boolean).map((p) => p.replace(/\D/g, ''))));
    if (!clean.length) return new Set<string>();
    const supabase = createClient();
    try {
      const found = new Set<string>();
      for (let i = 0; i < clean.length; i += 50) {
        const chunk = clean.slice(i, i + 50);
        const { data, error } = await supabase
          .from('leads')
          .select('phone')
          .or(chunk.map((p) => `phone.ilike.%${p.slice(-10)}%`).join(','));
        if (error) continue;
        (data || []).forEach((r: any) => {
          if (r?.phone) found.add(String(r.phone).replace(/\D/g, ''));
        });
      }
      return found;
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return new Set<string>();
    }
  },

  /**
   * Inserts a batch of pre-validated leads (single round-trip). Duplicate leads
   * are accepted without blocking and automatically flagged & routed to the
   * Duplicate Center by the database trigger and service layer.
   */
  async bulkInsert(rows: any[], userId: string) {
    if (!rows.length) return [];
    const supabase = createClient();
    // Duplicates are saved too; the database moves them to 'Duplicate Leads' and hides them from sales.
    // Auto-assignment for unassigned imported rows when rotation is on.
    const rotation = await computeRotationAssignments(rows);
    const finalRows = rows.map((r, i) => {
      const rot = rotation.get(i);
      if (!rot) return r;
      return {
        ...r,
        assignedTo: rot.id,
        assignedToName: rot.name,
        agent: rot.name,
        agentInitials: agentInitials(rot.name),
      };
    });
    const payload = finalRows.map((r) => {
      const row: any = leadToRow(r, userId);
      row.id = row.id || crypto.randomUUID();
      return row;
    });
    // No RETURNING (see create()): hidden duplicates must not turn the import into an error.
    const { error } = await supabase.from('leads').insert(payload);
    if (error) {
      throw error;
    }
    invalidateCache();
    const visibleById = new Map<string, any>();
    for (let i = 0; i < payload.length; i += 100) {
      const ids = payload.slice(i, i + 100).map((r: any) => r.id);
      const { data: part } = await supabase
        .from('leads')
        .select('*, assigned_to_profile:user_profiles!leads_assigned_to_fkey(id, full_name), lead_assignees(id, user_id, assigned_at, user_profiles:user_profiles!lead_assignees_user_id_fkey(id, full_name))')
        .in('id', ids);
      (part || []).forEach((r: any) => visibleById.set(r.id, r));
    }
    // Side effects only for leads this user can see; hidden duplicates still count as imported.
    const data = Array.from(visibleById.values());
    const hidden = payload
      .filter((r: any) => !visibleById.has(r.id))
      .map((r: any) => ({ ...r, created_at: new Date().toISOString() }));
    // Notify assignees & sync follow-ups in the background so import finishes immediately.
    void (async () => {
      try {
        const assignees = new Map<string, string[]>();
        (data || []).forEach((l: any) => {
          if (l.assigned_to) {
            assignees.set(l.assigned_to, [...(assignees.get(l.assigned_to) || []), l.id]);
          }
        });
        for (const [to, ids] of assignees.entries()) {
          await pushAssignmentNotifications(supabase, ids, to, 'Lead import');
        }
        await followUpsService.syncFromLead(data || []);
        emitFollowUpsChanged();
      } catch {}
    })();
    return [...data, ...hidden].map(rowToLead);
  },

  async update(id: string, lead: any) {
    const supabase = createClient();
    const [{ data: prev }, scope] = await Promise.all([
      supabase.from('leads').select('assigned_to').eq('id', id).maybeSingle(),
      getCachedActorScope(supabase),
    ]);
    const actorId = scope.userId;
    const payload: any = { ...leadToRow(lead), last_action_at: new Date().toISOString() };
    if (actorId) payload.last_action_by = actorId;
    // No RETURNING: changing the phone to an existing number makes the lead a hidden duplicate for sales.
    const { error } = await supabase.from('leads').update(payload).eq('id', id);
    if (error) throw error;
    invalidateCache();
    const { data: visible } = await supabase
      .from('leads')
      .select('*, assigned_to_profile:user_profiles!leads_assigned_to_fkey(id, full_name)')
      .eq('id', id)
      .maybeSingle();
    if (!visible) return rowToLead({ ...payload, id });
    const data: any = visible;
    // Notify the new assignee when a lead is (re)assigned through the edit modal (non-blocking).
    if (Array.isArray(lead.assignedToIds)) {
      await leadsService.setAssignees(id, lead.assignedToIds, lead.assignedToNames || (lead.agent ? [lead.agent] : undefined));
    } else {
      const nextAssignee = data?.assigned_to || null;
      if (nextAssignee && nextAssignee !== (prev?.assigned_to || null)) {
        void pushAssignmentNotifications(
          supabase,
          [id],
          nextAssignee,
          lead.assignedToName || lead.agent
        );
      }
    }
    void followUpsService.syncFromLead(data).then(() => emitFollowUpsChanged());
    return rowToLead(data);
  },

  async updateStatus(id: string, status: string) {
    const supabase = createClient();
    const scope = await getCachedActorScope(supabase);
    const actorId = scope.userId;
    const patch: any = {
      crm_status: status,
      lead_status: mapCrmStatusToLegacy(status),
      last_action_at: new Date().toISOString(),
    };
    if (actorId) patch.last_action_by = actorId;
    // No RETURNING: a lead moved to 'Duplicate Leads' is no longer readable by sales.
    const { error } = await supabase.from('leads').update(patch).eq('id', id);
    if (error) {
      throw new Error(
        describeLeadWriteError(error, 'status update')
      );
    }
    invalidateCache();
    const { data: visible } = await supabase.from('leads').select('*').eq('id', id).maybeSingle();
    if (!visible) return rowToLead({ ...patch, id });
    const data: any = visible;
    void Promise.allSettled([
      syncLeadFollowUpRow(id),
      followUpsService.syncFromLead(data),
    ]).then(() => emitFollowUpsChanged());
    return rowToLead(data);
  },

  /**
   * Schedules (or reschedules) a follow-up on a lead. Reuses the existing
   * `follow_up_due` DATE column — the DB trigger + syncFromLead keep the linked
   * `follow_ups` row in sync, which is what the Workspace Late/Today/Tomorrow
   * tabs read from.
   */
  async scheduleFollowUp(id: string, dueDate: string, actorId?: string | null, notes?: string) {
    const supabase = createClient();
    if (!actorId) {
      const scope = await getCachedActorScope(supabase);
      actorId = scope.userId;
    }
    const patch: any = { follow_up_due: dueDate, last_action_at: new Date().toISOString() };
    if (notes !== undefined && notes !== '') patch.notes = notes;
    if (actorId) patch.last_action_by = actorId;
    const { data, error } = await supabase.from('leads').update(patch).eq('id', id).select('*').single();
    if (error) throw error;
    invalidateCache();
    void Promise.allSettled([
      syncLeadFollowUpRow(id),
      followUpsService.syncFromLead(data),
    ]).then(() => emitFollowUpsChanged());
    return rowToLead(data);
  },

  /** Update only the lead notes without touching other fields */
  async updateNotes(id: string, notes: string) {
    const supabase = createClient();
    const scope = await getCachedActorScope(supabase);
    const patch: any = {
      notes,
      last_action_at: new Date().toISOString(),
    };
    if (scope.userId) patch.last_action_by = scope.userId;
    const { data, error } = await supabase
      .from('leads')
      .update(patch)
      .eq('id', id)
      .select('*')
      .single();
    if (error) throw error;
    invalidateCache();
    return rowToLead(data);
  },

  async setAssignees(id: string, userIds: string[], assigneeNames?: string[]) {
    const supabase = createClient();
    // One lead = one agent (migration 20261207040000): only the first pick is used.
    const cleanUserIds = Array.from(new Set(userIds.filter(Boolean))).slice(0, 1);
    await guardClaim(supabase, [id], cleanUserIds);
    try {
      const { error } = await supabase.rpc('set_lead_assignees', {
        p_lead_id: id,
        p_user_ids: cleanUserIds,
      });
      if (error) {
        // Fallback to direct table operations if RPC missing
        await supabase.from('lead_assignees').delete().eq('lead_id', id);
        if (cleanUserIds.length > 0) {
          const rows = cleanUserIds.map((uid) => ({ lead_id: id, user_id: uid }));
          await supabase.from('lead_assignees').insert(rows);
          await supabase.from('leads').update({ assigned_to: cleanUserIds[0] }).eq('id', id);
        } else {
          await supabase.from('leads').update({ assigned_to: null }).eq('id', id);
        }
      }
    } catch {
      // ignore
    }
    if (cleanUserIds.length > 0) {
      await pushAssignmentNotifications(supabase, [id], cleanUserIds, assigneeNames?.join(' & '));
    }
    invalidateCache();
  },

  async assignLead(id: string, assignedTo: string | string[] | null, assigneeNames?: string[]) {
    const targetUserIds = Array.isArray(assignedTo)
      ? assignedTo
      : (assignedTo ? [assignedTo] : []);
    await this.setAssignees(id, targetUserIds, assigneeNames);
    const supabase = createClient();
    const { data } = await supabase
      .from('leads')
      .select('id, assigned_to, agent, agent_initials, crm_status, lead_status, lead_assignees(id, user_id, assigned_at, user_profiles:user_profiles!lead_assignees_user_id_fkey(id, full_name))')
      .eq('id', id)
      .single();
    return data;
  },

  async delete(id: string) {
    const res = await fetch(`/api/leads/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) {
      let message = 'Failed to delete lead';
      try {
        const data = await res.json();
        if (data?.error) message = data.error;
      } catch {
        /* ignore parse errors */
      }
      throw new Error(message);
    }
    invalidateCache();
  },

  async bulkDelete(ids: string[]) {
    const res = await fetch('/api/leads/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    if (!res.ok) {
      let message = 'Failed to delete leads';
      try {
        const data = await res.json();
        if (data?.error) message = data.error;
      } catch {
        /* ignore parse errors */
      }
      throw new Error(message);
    }
    invalidateCache();
  },

  async bulkAssign(ids: string[], agent: string) {
    const supabase = createClient();
    const agentInitials = agent
      .split(' ')
      .map((p) => p[0])
      .join('')
      .toUpperCase()
      .slice(0, 2);
    let actorId: string | null = null;
    try {
      const { data: au } = await supabase.auth.getUser();
      actorId = au?.user?.id ?? null;
    } catch {}
    const patch: any = { agent, agent_initials: agentInitials, last_action_at: new Date().toISOString() };
    if (actorId) patch.last_action_by = actorId;
    const { error } = await supabase.from('leads').update(patch).in('id', ids);
    if (error) throw error;
    invalidateCache();
  },

  async bulkReferUsers(ids: string[], referredToUserId: string, referrerUserId?: string) {
    const supabase = createClient();
    let actorId: string | null = referrerUserId || null;
    if (!actorId) {
      try {
        const { data: au } = await supabase.auth.getUser();
        actorId = au?.user?.id ?? null;
      } catch {}
    }
    const patch: any = {
      referred_to: referredToUserId,
      referred_by: actorId,
      last_action_at: new Date().toISOString(),
    };
    if (actorId) patch.last_action_by = actorId;
    const { error } = await supabase.from('leads').update(patch).in('id', ids);
    if (error) throw error;
    invalidateCache();
  },

  async bulkAssignUsers(ids: string[], userIds: string | string[] | null, assigneeNames?: string | string[]) {
    const supabase = createClient();
    // One lead = one agent (migration 20261207040000): only the first pick is used.
    const targetUserIds = (Array.isArray(userIds) ? userIds : (userIds ? [userIds] : [])).slice(0, 1);
    await guardClaim(supabase, ids, targetUserIds);
    try {
      const { error } = await supabase.rpc('bulk_set_lead_assignees', {
        p_lead_ids: ids,
        p_user_ids: targetUserIds,
      });
      if (error) {
        for (const id of ids) {
          await this.setAssignees(id, targetUserIds);
        }
      }
    } catch {
      for (const id of ids) {
        await this.setAssignees(id, targetUserIds);
      }
    }
    const namesStr = Array.isArray(assigneeNames) ? assigneeNames.join(' & ') : assigneeNames;
    if (targetUserIds.length > 0) {
      await pushAssignmentNotifications(supabase, ids, targetUserIds, namesStr);
    }
    const { data: synced } = await supabase.from('leads').select('*').in('id', ids);
    await followUpsService.syncFromLead(synced || []);
    invalidateCache();
  },

  /**
   * Transaction-safe round-robin bulk assignment. Delegates to the
   * `bulk_assign_round_robin` RPC which updates every lead atomically and rolls
   * the whole batch back if any single lead fails (permission, missing user) —
   * a lead is never left partially assigned.
   */
  async bulkAssignRoundRobin(ids: string[], users: { id: string; name: string }[]) {
    const supabase = createClient();
    const { data, error } = await supabase.rpc('bulk_assign_round_robin', {
      p_lead_ids: ids,
      p_user_ids: users.map((u) => u.id),
    });
    if (error) throw error;

    // Follow-up sync + notifications remain best-effort after commit, so a
    // failure there can't leave assignment state inconsistent.
    try {
      const done = (data || []) as { lead_id: string; user_id: string; user_name: string }[];
      const byUser = new Map<string, string[]>();
      done.forEach((d) => {
        const list = byUser.get(d.user_id) || [];
        list.push(d.lead_id);
        byUser.set(d.user_id, list);
      });
      for (const u of users) {
        const userLeads = byUser.get(u.id);
        if (userLeads?.length) {
          await pushAssignmentNotifications(supabase, userLeads, u.id, u.name);
        }
      }
      const { data: synced } = await supabase.from('leads').select('*').in('id', ids);
      await followUpsService.syncFromLead(synced || []);
    } catch {
      // ignore — notifications/follow-up sync are best-effort
    }
    invalidateCache();
    return (data || []) as { lead_id: string; user_id: string; user_name: string }[];
  },

  /**
   * Put every listed lead in one stage with a single statement per chunk (used when the owner picks the stage while
   * assigning). A chunk either fully applies or fails, and the error is thrown so the caller can report it.
   */
  async bulkSetStatus(ids: string[], status: string) {
    if (!ids.length) return;
    const supabase = createClient();
    const scope = await getCachedActorScope(supabase);
    const patch: any = {
      crm_status: status,
      lead_status: mapCrmStatusToLegacy(status),
      last_action_at: new Date().toISOString(),
    };
    if (scope.userId) patch.last_action_by = scope.userId;
    for (let i = 0; i < ids.length; i += 150) {
      const { error } = await supabase.from('leads').update(patch).in('id', ids.slice(i, i + 150));
      if (error) throw new Error(describeLeadWriteError(error, 'stage update'));
    }
    invalidateCache();
    emitFollowUpsChanged();
  },

  /**
   * Writes one row to the assignment history (who assigned, how many, to whom, into which stage, and what the leads
   * looked like). Best effort: a failure here must never make the assignment itself look failed.
   */
  async logAssignmentBatch(batch: AssignmentBatchInput) {
    try {
      const supabase = createClient();
      const summary = summarizeLeads(batch.leads);
      await supabase.from('lead_assignment_batches').insert({
        created_by_name: batch.createdByName || null,
        kind: batch.kind,
        team_name: batch.teamName || null,
        stage: batch.stage || null,
        lead_count: batch.leads.length,
        lead_ids: batch.leads.map((l) => l.id).filter(Boolean),
        assignees: batch.assignees,
        ...summary,
      });
    } catch {
      /* history is a nicety */
    }
  },

  /** Bulk-assign a team label (leads.team) to the selected leads. */
  async bulkSetTeam(ids: string[], teamName: string) {
    const supabase = createClient();
    const { error } = await supabase.rpc('bulk_set_team', {
      p_lead_ids: ids,
      p_team: teamName,
    });
    if (error) throw error;
    invalidateCache();
  },

  async getStatusCounts(filterOrAssignee?: string | LeadQueryFilters) {
    const supabase = createClient();
    const params: LeadQueryFilters =
      typeof filterOrAssignee === 'string'
        ? { assignedTo: filterOrAssignee }
        : (filterOrAssignee || {});

    // Fast path: one GROUP BY in SQL (migration 20261102000000). Used for the filters it can express;
    // anything else (activity/call date filters, recently-called exclusions…) takes the paged path below.
    const needsPagedPath = Boolean(
      params.action || params.actionTaken || params.contacted || params.actionFrom || params.actionTo ||
        params.called || params.calledFrom || params.calledTo || params.assignedTo || params.overdue || params.priority ||
        params.dateFrom || params.dateTo || params.noteSearch ||
        (params.recentlyCalledIds && params.recentlyCalledIds.length)
    );
    if (!needsPagedPath) {
      try {
        const scope = await getCachedActorScope(supabase);
        const restricted = !!scope.userId && !isAdminRole(scope.role);
        const isLead = scope.role === 'team_leader' || scope.role === 'Team Lead' || scope.role === 'manager';
        let ownerIds: string[] | null = null;
        if (params.agent) {
          const exact = params.agent.replace(/[\\%_]/g, '');
          let { data: us } = await supabase.from('user_profiles').select('id').ilike('full_name', exact);
          if (!us?.length) {
            ({ data: us } = await supabase.from('user_profiles').select('id').ilike('full_name', `%${params.agent}%`));
          }
          ownerIds = (us || []).map((u: any) => u.id);
        }
        const { data: rows, error: rpcErr } = await supabase.rpc('lead_status_counts_filtered', {
          p_search: params.search?.trim() || null,
          p_source: params.source || null,
          p_project: params.project || null,
          p_property_type: params.propertyType || null,
          p_only_mine: restricted && !isLead,
          p_member_ids: restricted && isLead ? scope.memberIds : null,
          // an owner filter that matches nobody must match nothing (empty array), not everything
          p_owner_ids: ownerIds,
          p_agent_text: params.agent || null,
        });
        if (!rpcErr && Array.isArray(rows)) {
          const c: Record<string, number> = {};
          (rows as { status: string; count: number }[]).forEach((r) => {
            c[r.status] = Number(r.count);
          });
          return c;
        }
      } catch {
        // function not deployed yet / transient error: use the paged path
      }
    }

    try {
      const baseQuery = supabase
        .from('leads')
        .select('crm_status, lead_status');

      const { query: filteredQuery, isFilteredOut } = await applyLeadFilters(
        supabase,
        baseQuery,
        params,
        { excludeStatus: true }
      );

      if (isFilteredOut) {
        return {};
      }

      // A single select is capped at 1000 rows by PostgREST; page through everything so the
      // per-status counts add up to the real total.
      const pagedQuery: any = (filteredQuery as any).order('id', { ascending: true });
      // concurrency 1: this builder is reused (and mutated by .range()) for every page.
      const { data, error } = await fetchAllRows<any>((from, to) => pagedQuery.range(from, to), 1000, 100000, 1);
      if (error || !Array.isArray(data)) {
        // Fallback to rpc if available and no extra filters
        const hasExtraFilters = Boolean(
          params.search || params.agent || params.source || params.project ||
          params.propertyType || params.action || params.actionTaken || params.called
        );
        if (!hasExtraFilters) {
          try {
            const rpcParams = params.assignedTo ? { p_assigned_to: params.assignedTo } : {};
            const { data: rpcData, error: rpcErr } = await supabase.rpc('get_lead_status_counts', rpcParams);
            if (!rpcErr && Array.isArray(rpcData)) {
              const c: Record<string, number> = {};
              (rpcData as { status: string; count: number }[]).forEach((r) => {
                c[r.status] = Number(r.count);
              });
              if (Object.keys(c).length) return c;
            }
          } catch {}
        }
        return {};
      }

      const counts: Record<string, number> = {};
      data.forEach((row: any) => {
        const s = row.crm_status || row.lead_status || 'Fresh Leads';
        counts[s] = (counts[s] || 0) + 1;
      });
      return counts;
    } catch {
      return {};
    }
  },

  /**
   * Lightweight dashboard KPIs. Every query is best-effort: a missing column
   * or table must never break the dashboard — we fall back to zeros.
   */
  async getDashboardStats() {
    const supabase = createClient();
    const empty = {
      total: 0,
      new30d: 0,
      unassigned: 0,
      hot: 0,
      reservations: 0,
      doneDeals: 0,
      conversionPct: 0,
      revenue: 0,
    };
    try {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const countExact = async (query: any) => {
        try {
          const r = await query;
          return r?.error ? 0 : Number(r?.count || 0);
        } catch {
          return 0;
        }
      };
      // Revenue is summed in SQL (deal_revenue RPC); the row fetch is only a fallback if the RPC is missing.
      const revenuePromise = (async (): Promise<number> => {
        try {
          const r: any = await supabase.rpc('deal_revenue');
          if (!r?.error && r?.data != null) return Number(r.data) || 0;
        } catch {
          /* fall through to the row-based fallback */
        }
        try {
          const r = await supabase
            .from('leads')
            .select('final_price, total_price')
            .in('crm_status', ['Done Deal', 'Won']);
          return (r?.error ? [] : r.data || []).reduce(
            (sum: number, row: any) => sum + Number(row.final_price || row.total_price || 0),
            0
          );
        } catch {
          return 0;
        }
      })();
      const [statusCounts, newCount, unassignedCount, hotCount, revenue] = await Promise.all([
        this.getStatusCounts().catch(() => ({})),
        countExact(
          supabase
            .from('leads')
            .select('id', { count: 'exact', head: true })
            .gte('created_at', thirtyDaysAgo)
        ),
        countExact(
          supabase
            .from('leads')
            .select('id', { count: 'exact', head: true })
            .is('assigned_to', null)
        ),
        countExact(
          supabase
            .from('leads')
            .select('id', { count: 'exact', head: true })
            .eq('lead_rating', 'Hot')
        ),
        revenuePromise,
      ]);
      const doneDeals =
        Number((statusCounts as Record<string, number>)['Done Deal'] || 0) +
        Number((statusCounts as Record<string, number>)['Won'] || 0);
      const total = Object.values(statusCounts as Record<string, number>).reduce(
        (sum: number, v: any) => sum + Number(v || 0),
        0
      );
      return {
        total,
        new30d: Number(newCount || 0),
        unassigned: Number(unassignedCount || 0),
        hot: Number(hotCount || 0),
        reservations: Number((statusCounts as Record<string, number>)['Reservation'] || 0),
        doneDeals,
        conversionPct: total > 0 ? Math.round((doneDeals / total) * 1000) / 10 : 0,
        revenue,
      };
    } catch {
      return empty;
    }
  },

  /**
   * Paginated, server-side filtered leads query — used by the leads list so we
   * never transfer the full table to the browser.
   */
  async getPage(params?: {
    page?: number;
    pageSize?: number;
    search?: string;
    status?: string;
    source?: string;
    agent?: string;
    project?: string;
    propertyType?: string;
    action?: string;
    sortKey?: string;
    sortDir?: 'asc' | 'desc';
    /** Lead IDs to exclude from the result — used to optimistically remove leads
     *  after a call is logged so the queue reflects the change instantly. */
    recentlyCalledIds?: string[];
    /** @deprecated — use actionTaken. Kept so old URLs still work. */
    contacted?: '' | 'today' | 'not-today';
    /** Action Taken filter (replaces Contacted): 'today' = any key action today
     *  (call, note, stage, follow-up), 'no-action' = nothing recorded today/ever,
     *  '' = all. Date range via actionFrom/actionTo (YYYY-MM-DD). */
    actionTaken?: '' | 'today' | 'no-action';
    actionFrom?: string;
    actionTo?: string;
    /** Called filter: did sales log a call? ''=all, 'called'=has call, 'not-called'=never called. Date range via calledFrom/calledTo. */
    called?: '' | 'called' | 'not-called';
    calledFrom?: string;
    calledTo?: string;
    overdue?: boolean;
    priority?: string;
    dateField?: '' | 'created' | 'assigned' | 'action';
    dateFrom?: string;
    dateTo?: string;
    noteSearch?: string;
  }) {
    const supabase = createClient();
    const {
      page = 1,
      pageSize = 25,
      search = '',
      status = '',
      source = '',
      agent = '',
      project = '',
      propertyType = '',
      action = '',
      sortKey = 'createdAt',
      sortDir = 'desc',
      recentlyCalledIds = [],
      contacted = '',
      actionTaken: rawActionTaken = '' as '' | 'today' | 'no-action',
      actionFrom = '',
      actionTo = '',
      called = '' as '' | 'called' | 'not-called',
      calledFrom = '',
      calledTo = '',
    } = params || {};
    // Normalize deprecated contacted → actionTaken (so existing bookmarks keep working)
    let actionTaken: '' | 'today' | 'no-action' = rawActionTaken;
    if (!actionTaken && contacted) {
      if (contacted === 'today') actionTaken = 'today';
      else if (contacted === 'not-today') actionTaken = 'no-action';
    }
    const q = search.trim();

    const columnMap: Record<string, string> = {
      name: 'name',
      budgetMin: 'budget_min',
      source: 'source',
      agent: 'agent',
      status: 'crm_status',
      followUpDue: 'follow_up_due',
      createdAt: 'created_at',
      lastActionAt: 'last_real_action_at',
    };
    const column = columnMap[sortKey] || 'created_at';

    try {
      const baseQuery = supabase
        .from('leads')
        .select('*, assigned_to_profile:user_profiles!leads_assigned_to_fkey(id, full_name), lead_assignees(id, user_id, assigned_at, user_profiles:user_profiles!lead_assignees_user_id_fkey(id, full_name))', {
          count: 'exact',
        });

      const {
        query,
        isFilteredOut,
        hasActionFilter,
        useFallbackContacted,
        fallbackSet,
        calledSet,
      } = await applyLeadFilters(supabase, baseQuery, params || {});

      if (isFilteredOut) {
        return { data: [], total: 0, page, pageSize };
      }

      const from = Math.max(0, (page - 1) * pageSize);
      const to = from + pageSize - 1;

      // Tie-breaker on id: many leads share the same timestamp (imports), and without a unique final sort key the
      // database may return the same lead on two pages ("the same lead appears twice").
      const { data, error, count } = await query
        .order(column, { ascending: sortDir !== 'desc', ...(column === 'last_real_action_at' ? { nullsFirst: false } : {}) })
        .order('id', { ascending: true })
        .range(from, to);

      if (error) {
        if (isSchemaError(error) && hasActionFilter && !useFallbackContacted) {
          try {
            const start = new Date();
            start.setHours(0, 0, 0, 0);
            const end = new Date();
            end.setHours(23, 59, 59, 999);
            const startIso = start.toISOString();
            const endIso = end.toISOString();
            const [{ data: todayLogs }, { data: todayFUs }] = await Promise.all([
              supabase.from('call_logs').select('entity_id').eq('entity_type', 'lead').gte('created_at', startIso).lte('created_at', endIso),
              supabase.from('follow_ups').select('lead_id').gte('created_at', startIso).lte('created_at', endIso),
            ]);
            const ids = [
              ...((todayLogs || []).map((r: any) => r.entity_id) as (string | null | undefined)[]),
              ...((todayFUs || []).map((r: any) => r.lead_id) as (string | null | undefined)[]),
            ].filter((v): v is string => !!v);
            const s = new Set(ids);
            let retryQuery: any = supabase
              .from('leads')
              .select('*, assigned_to_profile:user_profiles!leads_assigned_to_fkey(id, full_name)', { count: 'exact' });
            if (q) retryQuery = applyLeadSearch(retryQuery, q);
            if (status) retryQuery = applyStageFilter(retryQuery, 'crm_status', status);
            if (source) retryQuery = retryQuery.eq('source', source);
            if (agent) retryQuery = retryQuery.eq('agent', agent);
            if (project) retryQuery = retryQuery.eq('project', project);
            if (propertyType) retryQuery = retryQuery.eq('property_type', propertyType);
            if (Array.isArray(recentlyCalledIds) && recentlyCalledIds.length > 0) {
              retryQuery = retryQuery.not('id', 'in', `(${recentlyCalledIds.map((id) => `"${id}"`).join(',')})`);
            }
            if (actionTaken === 'today' || contacted === 'today') {
              if (!s.size) return { data: [], total: 0, page, pageSize };
              retryQuery = retryQuery.in('id', [...s]);
            } else if ((actionTaken === 'no-action' || contacted === 'not-today') && s.size) {
              retryQuery = retryQuery.not('id', 'in', `(${[...s].map((id) => `"${id}"`).join(',')})`);
            }
            const r2: any = await retryQuery.order(column, { ascending: sortDir !== 'desc', ...(column === 'last_real_action_at' ? { nullsFirst: false } : {}) }).order('id', { ascending: true }).range(from, to);
            if (r2.error) throw new Error(r2.error.message || 'Failed to load leads');
            return {
              data: (r2.data || []).map((row: any) => {
                const mapped = rowToLead(row);
                return { ...mapped, contactedToday: s.has(row.id), actionTakenToday: s.has(row.id), hasBeenCalled: s.has(row.id) };
              }),
              total: r2.count ?? (r2.data || []).length,
              page,
              pageSize,
            };
          } catch (e: any) {
            throw new Error(error.message || 'Failed to load leads');
          }
        }
        throw new Error(error.message || 'Failed to load leads');
      }
      // Derive hasBeenCalled without an extra blocking DB query when calledSet is not active
      const pageCalledSet: Set<string> | null = calledSet;
      return {
        data: (data || []).map((row: any) => {
          const mapped = rowToLead(row);
          if (fallbackSet) {
            const v = fallbackSet.has(row.id);
            return { ...mapped, contactedToday: v, actionTakenToday: v, hasBeenCalled: pageCalledSet ? pageCalledSet.has(row.id) : Boolean(row.last_contact || row.last_action_at) };
          }
          const hasBeenCalled = pageCalledSet ? pageCalledSet.has(row.id) : Boolean(row.last_contact || row.last_action_at);
          return { ...mapped, hasBeenCalled };
        }),
        total: count ?? (data || []).length,
        page,
        pageSize,
      };
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      throw err;
    }
  },

  /** A specific set of leads, returned in the order of `ids` (Sales Performance → "Open in Leads"). Leads the
   *  caller may not see (RLS) are simply missing from the result. */
  async getByIds(ids: string[]) {
    const supabase = createClient();
    if (!ids.length) return [];
    const { data, error } = await supabase
      .from('leads')
      .select('*, assigned_to_profile:user_profiles!leads_assigned_to_fkey(id, full_name), lead_assignees(id, user_id, assigned_at, user_profiles:user_profiles!lead_assignees_user_id_fkey(id, full_name))')
      .in('id', ids);
    if (error) throw new Error(error.message || 'Failed to load leads');
    const byId = new Map<string, any>((data || []).map((r: any) => [r.id, r]));
    return ids
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((row: any) => ({ ...rowToLead(row), hasBeenCalled: Boolean(row.last_contact || row.last_action_at) }));
  },

  /** Recent leads only (used by the dashboard activity feed). */
  async getRecent(limit = 7) {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('leads')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map(rowToLead);
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },
};

function rowToLead(row: any) {
  const lastActionAt: string | null = row.last_real_action_at ?? null;
  let actionTakenToday = false;
  if (lastActionAt) {
    try {
      const d = new Date(lastActionAt);
      const now = new Date();
      actionTakenToday =
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate();
    } catch {
      actionTakenToday = false;
    }
  }
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    phone2: row.phone2 || '',
    assignedAt: row.assigned_at || null,
    createdAtIso: row.created_at || null,
    email: row.email,
    propertyType: row.property_type,
    budgetMin: Number(row.budget_min),
    budgetMax: Number(row.budget_max),
    source: row.source,
    leadSourceId: row.lead_source_id || null,
    agent: row.agent,
    agentInitials: row.agent_initials,
    status: row.crm_status || row.lead_status || 'Fresh Leads',
    isDuplicate: Boolean(row.is_duplicate || row.crm_status === 'Duplicate Leads'),
    duplicateOfLeadId: row.duplicate_of_lead_id || null,
    routedToDuplicateCenterAt: row.routed_to_duplicate_center_at || null,
    ...(() => {
      const rawAssignees: any[] = Array.isArray(row.lead_assignees) ? row.lead_assignees : [];
      const assignees = rawAssignees.map((la: any) => ({
        userId: la.user_id,
        userName: la.user_profiles?.full_name || la.user_profile?.full_name || null,
        assignedAt: la.assigned_at || null,
      }));
      if (assignees.length === 0 && row.assigned_to) {
        assignees.push({
          userId: row.assigned_to,
          userName: row.assigned_to_profile?.full_name || null,
          assignedAt: null,
        });
      }
      const assignedToIds = assignees.map((a: any) => a.userId).filter(Boolean);
      const assignedToNames = assignees.map((a: any) => a.userName).filter(Boolean) as string[];
      const assignedToName = assignedToNames.length > 0 ? assignedToNames.join(' & ') : (row.assigned_to_profile?.full_name || null);
      return {
        assignedTo: assignedToIds[0] || row.assigned_to || null,
        assignedToName,
        assignees,
        assignedToIds,
        assignedToNames,
      };
    })(),
    referredTo: row.referred_to || null,
    referredToName: row.referred_to_profile?.full_name || null,
    referredBy: row.referred_by || null,
    referredByName: row.referred_by_profile?.full_name || null,
    adminId: row.admin_id || null,
    adminName: row.admin?.full_name || null,
    lastContact: row.last_contact,
    followUpDue: row.follow_up_due,
    lastActionAt,
    lastActionBy: row.last_action_by ?? null,
    actionTakenToday,
    // backward compat: contactedToday was call_logs+follow_ups created today; keep alias
    contactedToday: actionTakenToday,
    notes: row.notes,
    location: row.location,
    developer: row.developer,
    project: row.project,
    unit: row.unit,
    interestLevel: row.interest_level,
    leadRating: row.lead_rating || '',
    priority: row.priority || 'Normal',
    team: row.team || '',
    csAgent: row.cs_agent || '',
    unitId: row.unit_id || null,
    unitArea: Number(row.unit_area || 0),
    unitPrice: Number(row.unit_price || 0),
    totalPrice: Number(row.total_price || 0),
    downPayment: Number(row.down_payment || 0),
    downPaymentPct: Number(row.down_payment_pct || 0),
    installmentAmount: Number(row.installment_amount || 0),
    installmentCount: Number(row.installment_count || 0),
    installmentFrequency: Number(row.installment_frequency || 12),
    paymentStartDate: row.payment_start_date || '',
    reservationAmount: Number(row.reservation_amount || 0),
    maintenanceFees: Number(row.maintenance_fees || 0),
    remainingAmount: Number(row.remaining_amount || 0),
    paymentStatus: row.payment_status || 'Not Started',
    reservationDate: row.reservation_date || '',
    closingDate: row.closing_date || '',
    finalPrice: Number(row.final_price || 0),
    commission: Number(row.commission || 0),
    createdAt: row.created_at?.split('T')[0] || row.created_at,
  };
}

export const leadSourcesService = {
  async getActive() {
    try {
      const res = await fetch('/api/lead-sources?active=true', { cache: 'no-store' });
      if (!res.ok) return [];
      const j = await res.json().catch(() => null);
      return j?.sources || [];
    } catch {
      return [];
    }
  },
  async getAll() {
    try {
      const res = await fetch('/api/lead-sources?active=false', { cache: 'no-store' });
      if (!res.ok) return [];
      const j = await res.json().catch(() => null);
      return j?.sources || [];
    } catch {
      return [];
    }
  },
  async create(name: string) {
    const res = await fetch('/api/lead-sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw new Error(j?.error || 'Failed to create source');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('brokly:lead-sources-changed', { detail: j.source }));
    }
    return j.source;
  },
  async update(id: string, patch: { name?: string; is_active?: boolean }) {
    const res = await fetch(`/api/lead-sources/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw new Error(j?.error || 'Failed to update source');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('brokly:lead-sources-changed', { detail: j.source }));
    }
    return j.source;
  },
  /** Deletes a source, or deactivates it when leads still use it (`softDeleted`). */
  async remove(id: string): Promise<{ deleted?: boolean; softDeleted?: boolean }> {
    const res = await fetch(`/api/lead-sources/${id}`, { method: 'DELETE' });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw new Error(j?.error || 'Failed to delete source');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('brokly:lead-sources-changed'));
    }
    return j || {};
  },
  onSourcesChanged(callback: (source?: any) => void) {
    if (typeof window === 'undefined') return () => {};
    const handler = (e: Event) => callback((e as CustomEvent).detail);
    window.addEventListener('brokly:lead-sources-changed', handler);
    return () => window.removeEventListener('brokly:lead-sources-changed', handler);
  },
};

function leadToRow(lead: any, userId?: string) {
  const cleanPhone = String(lead.phone || '').trim();
  const cleanName = String(lead.name || '').trim() || (cleanPhone ? `Lead (${cleanPhone.slice(-4)})` : 'New Lead');
  const row: any = {
    name: cleanName,
    phone: cleanPhone,
    email: lead.email ? String(lead.email).trim() : '',
    property_type: lead.propertyType || '',
    budget_min: lead.budgetMin ?? 0,
    budget_max: lead.budgetMax ?? 0,
    source: lead.source,
    lead_source_id: lead.leadSourceId || lead.lead_source_id || null,
    agent: lead.agent,
    agent_initials: lead.agentInitials,
    crm_status: lead.status,
    lead_status: mapCrmStatusToLegacy(lead.status),
    last_contact: lead.lastContact,
    follow_up_due: lead.followUpDue,
    notes: lead.notes,
    location: lead.location,
    developer: lead.developer || '',
    project: lead.project || '',
    assigned_to: lead.assignedTo || null,
    referred_to: lead.referredTo || null,
    referred_by: lead.referredBy || null,
    unit: lead.unit || '',
    interest_level: lead.interestLevel || '',
    lead_rating: lead.leadRating || '',
    priority: lead.priority || 'Normal',
    team: lead.team || '',
    cs_agent: lead.csAgent || '',
    unit_id: lead.unitId || null,
    unit_area: lead.unitArea ?? 0,
    unit_price: lead.unitPrice ?? 0,
    total_price: lead.totalPrice ?? 0,
    down_payment: lead.downPayment ?? 0,
    down_payment_pct: lead.downPaymentPct ?? 0,
    installment_amount: lead.installmentAmount ?? 0,
    installment_count: lead.installmentCount ?? 0,
    installment_frequency: lead.installmentFrequency ?? 12,
    payment_start_date: lead.paymentStartDate || null,
    reservation_amount: lead.reservationAmount ?? 0,
    maintenance_fees: lead.maintenanceFees ?? 0,
    remaining_amount: lead.remainingAmount ?? 0,
    payment_status: lead.paymentStatus || 'Not Started',
    reservation_date: lead.reservationDate || null,
    closing_date: lead.closingDate || null,
    final_price: lead.finalPrice ?? 0,
    commission: Number(lead.commission ?? 0),
    // Only written when the caller sends it, so partial updates never blank the second number.
    ...('phone2' in lead ? { phone2: String(lead.phone2 || '').trim() || null } : {}),
  };
  if (lead.createdAt) {
    const iso = String(lead.createdAt);
    row.created_at = /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : iso;
  }
  if (userId) row.created_by = userId;
  return row;
}

function describeLeadWriteError(error: any, action: string): string {
  const msg = typeof error?.message === 'string' ? error.message : String(error || '');
  if (/permission denied|row-level security|violates row-level security/i.test(msg)) {
    return `You don't have permission to ${action} this lead. Ask an admin to check your role.`;
  }
  if (/relation ["']?[a-z_]+["']? does not exist/i.test(msg)) {
    return `A required database table is missing (${msg}). Ask an admin to run the latest migrations.`;
  }
  if (/column .* does not exist/i.test(msg)) {
    return `A required database column is missing (${msg}). Ask an admin to run the latest migrations.`;
  }
  if (/new row violates/i.test(msg)) {
    return `This ${action} was rejected by the database: ${msg}`;
  }
  return `${action[0].toUpperCase()}${action.slice(1)} failed: ${msg}`;
}

function mapCrmStatusToLegacy(crmStatus: string): string {
  const map: Record<string, string> = {
    'Fresh Leads': 'New',
    'Cold Calls': 'Contacted',
    'Pending Leads': 'Contacted',
    'Following Up': 'Qualified',
    'Follow Up After Meeting': 'Qualified',
    Meeting: 'Site Visit Scheduled',
    Interested: 'Qualified',
    'Not Interested': 'Lost',
    Cancellation: 'Lost',
    'Done Deal': 'Won',
    Reservation: 'Negotiation',
    'Duplicate Leads': 'Lost',
    'Wrong Number': 'Lost',
    'Data Rotation': 'Contacted',
    'Closed Number': 'Lost',
    'No Answer': 'Contacted',
    'No Answer At All': 'Contacted',
    'Low Budget': 'Lost',
    'Reschedule Meeting': 'Site Visit Scheduled',
  };
  return map[crmStatus] || 'New';
}

// ─── FOLLOW-UPS ──────────────────────────────────────────────────────────────

export const followUpsService = {
  /**
   * Default: the light feed (up to `overdue` overdue rows, untouched leads first, + due up to next week +
   * latest completed). `{ all: true }` loads every open follow-up (heavy for admins: thousands of rows).
   * `onMeta` receives the person's total overdue count, so the page can offer the next batch.
   */
  async getAll(opts: { all?: boolean; overdue?: number; onMeta?: (m: { overdueTotal: number | null }) => void } = {}) {
    // Preferred path: RLS-proof server read via GET /api/follow-ups, whose
    // canonical contract is `{ followUps, count }` (same as
    // /api/workspace/follow-ups). Accept `{ data }` / `{ data: { data } }`
    // defensively too, so a contract drift can never silently empty the page
    // with `undefined`. Falls back to the direct query below on network failure.
    try {
      const url = opts.all ? '/api/follow-ups?all=1' : `/api/follow-ups${opts.overdue ? `?overdue=${opts.overdue}` : ''}`;
      const res = await fetch(url, { cache: 'no-store' });
      const j = await res.json().catch(() => null);
      if (res.ok && j && typeof j === 'object') {
        const t = (j as any).overdueTotal;
        opts.onMeta?.({ overdueTotal: typeof t === 'number' ? t : null });
      }
      if (res.ok && j && typeof j === 'object') {
        if (typeof (j as any).error === 'string' && (j as any).error) {
          console.error('[crmService.followUpsService.getAll] API error:', (j as any).error);
        }
        const list =
          (j as any).followUps ??
          (j as any).followups ??
          (j as any).data?.data ??
          (j as any).data ??
          null;
        if (Array.isArray(list)) {
          // API rows are already camelCase; map only raw snake_case rows.
          return list.map((r: any) =>
            r && typeof r === 'object' && 'contact_name' in r ? rowToFollowUp(r) : r
          );
        }
      } else if (res.status === 401 && process.env.NODE_ENV !== 'production') {
        console.error('[crmService.followUpsService.getAll] API unauthorized');
      }
    } catch (e) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('[crmService.followUpsService.getAll] API fetch failed, falling back:', e);
      }
    }
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('follow_ups')
        .select('*')
        .order('due_date', { ascending: true });
      if (error) {
        if (process.env.NODE_ENV !== 'production') console.error('[crmService.followUpsService.getAll] supabase error:', error);
        if (isSchemaError(error)) throw error;
        return [];
      }
      const mapped = (data || []).map(rowToFollowUp);
      return mapped;
    } catch (err: any) {
      console.error('[crmService.followUpsService.getAll] caught exception:', err);
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  /** Only follow-ups that are still actionable and overdue. RLS-proof via GET /api/follow-ups. */
  async getOverdue(limit = 8) {
    try {
      const all: any[] = await (followUpsService.getAll() as Promise<any[]>);
      const today = getLocalTodayDateString();
      return (all || [])
        .filter((f: any) => f.dueDate < today && isFollowUpActive(f.status))
        .sort((a: any, b: any) => {
          const dateCmp = (a.dueDate || '').localeCompare(b.dueDate || '');
          if (dateCmp !== 0) return dateCmp;
          return (a.dueTime || '').localeCompare(b.dueTime || '');
        })
        .slice(0, limit);
    } catch {
      return [];
    }
  },

  /** Only follow-ups that are due today and still actionable. RLS-proof via GET /api/follow-ups. */
  async getToday(limit = 8) {
    try {
      const all: any[] = await (followUpsService.getAll() as Promise<any[]>);
      const today = getLocalTodayDateString();
      return (all || [])
        .filter((f: any) => f.dueDate === today && isFollowUpActive(f.status))
        .sort((a: any, b: any) => {
          const timeCmp = (a.dueTime || '').localeCompare(b.dueTime || '');
          if (timeCmp !== 0) return timeCmp;
          return (a.contactName || '').localeCompare(b.contactName || '');
        })
        .slice(0, limit);
    } catch {
      return [];
    }
  },

  /** Only follow-ups that are scheduled for the future (tomorrow onwards). RLS-proof via GET /api/follow-ups. */
  async getUpcoming(limit = 8) {
    try {
      const all: any[] = await (followUpsService.getAll() as Promise<any[]>);
      const today = getLocalTodayDateString();
      return (all || [])
        .filter((f: any) => f.dueDate > today && isFollowUpActive(f.status))
        .sort((a: any, b: any) => {
          const dateCmp = (a.dueDate || '').localeCompare(b.dueDate || '');
          if (dateCmp !== 0) return dateCmp;
          return (a.dueTime || '').localeCompare(b.dueTime || '');
        })
        .slice(0, limit);
    } catch {
      return [];
    }
  },

  /** Due today or later, still actionable (mobile dashboard). RLS-proof via GET /api/follow-ups. */
  async getTodayAndPending(limit = 8) {
    try {
      const all: any[] = await (followUpsService.getAll() as Promise<any[]>);
      const today = getLocalTodayDateString();
      return (all || [])
        .filter((f: any) => f.dueDate >= today && isFollowUpActive(f.status))
        .sort((a: any, b: any) => {
          const dateCmp = (a.dueDate || '').localeCompare(b.dueDate || '');
          if (dateCmp !== 0) return dateCmp;
          return (a.dueTime || '').localeCompare(b.dueTime || '');
        })
        .slice(0, limit);
    } catch {
      return [];
    }
  },

  /** Overdue + due-today + upcoming counts for the dashboard widgets and KPI row. RLS-proof via GET /api/follow-ups. */
  async getDashboardCounts() {
    // Counts come from SQL so the real totals show without downloading thousands of rows.
    try {
      const res = await fetch('/api/follow-ups?counts=1', { cache: 'no-store' });
      const j = await res.json().catch(() => null);
      if (res.ok && j?.counts) {
        return {
          overdue: Number(j.counts.overdue) || 0,
          dueToday: Number(j.counts.dueToday) || 0,
          upcoming: Number(j.counts.upcoming) || 0,
        };
      }
    } catch {}
    try {
      const all: any[] = await (followUpsService.getAll() as Promise<any[]>);
      const today = getLocalTodayDateString();
      let overdue = 0;
      let dueToday = 0;
      let upcoming = 0;
      for (const f of all || []) {
        if (!isFollowUpActive(f.status)) continue;
        if (f.dueDate < today) overdue++;
        else if (f.dueDate === today) dueToday++;
        else if (f.dueDate > today) upcoming++;
      }
      return { overdue, dueToday, upcoming };
    } catch {
      return { overdue: 0, dueToday: 0, upcoming: 0 };
    }
  },

  async create(fu: any, userId: string) {
    // Prefer the service-side route: it validates required fields and upserts
    // on lead_id, so RLS/unique-constraint failures can never silently drop
    // the reminder. Direct insert is only a network-failure fallback.
    try {
      const res = await fetch('/api/follow-ups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fu, leadId: fu.leadId || undefined }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j?.error || 'Failed to create follow-up');
      invalidateCache();
      // Wake every dashboard follow-up surface (KPIs, overdue, today list).
      emitFollowUpsChanged();
      return j.followUp;
    } catch (e: any) {
      // Only fall back to a direct insert when the API itself is unreachable
      // (network error with no server message). Validation/DB errors throw.
      if (e instanceof TypeError) {
        const supabase = createClient();
        const { data, error } = await supabase
          .from('follow_ups')
          .insert(followUpToRow(fu, userId))
          .select()
          .single();
        if (error) throw error;
        invalidateCache();
        emitFollowUpsChanged();
        return rowToFollowUp(data);
      }
      throw e;
    }
  },

  /**
   * Derives a scheduled follow-up directly from a lead so that leads moved to
   * a follow-up stage (Following Up / Interested / etc.) immediately show up
   * on the Follow-ups + Workspace pages. Mirrors the DB trigger; also used as
   * a client-side fallback so the feature works even without a trigger.
   * Accepts a single lead row or an array.
   */
  async syncFromLead(leadOrArray: any) {
    if (!leadOrArray) return;
    const supabase = createClient();
    try {
      const rows = Array.isArray(leadOrArray) ? leadOrArray : [leadOrArray];
      if (!rows.length) return;
      // Terminal stages skip auto-creation — EXCEPT No Answer, which is a
      // retry queue: an explicit follow-up date must always survive as a
      // Pending reminder (mirrors /api/follow-ups/sync CANCEL_STATUSES).
      const terminal = new Set([
        'Done Deal',
        'Not Interested',
        'Cancellation',
        'Duplicate Leads',
        'Wrong Number',
        'Closed Number',
        'Low Budget',
        'Data Rotation',
        'Won',
        'Lost',
      ]);
      let didWrite = false;
      for (const lead of rows) {
        const status = lead.crm_status || lead.lead_status || '';
        const due = lead.follow_up_due;
        if (!due || terminal.has(status)) continue;
        const assignee = lead.assigned_to || lead.created_by || null;
        const { error } = await supabase.from('follow_ups').upsert(
          {
            lead_id: lead.id,
            title: `Follow up: ${lead.name || ''}`,
            contact_name: lead.name || '',
            contact_type: 'Lead',
            contact_phone: lead.phone || '',
            contact_email: lead.email || '',
            follow_up_type: 'Call',
            follow_up_status: 'Pending',
            priority: 'Medium',
            due_date: due,
            due_time: '09:00',
            agent: lead.agent || '',
            agent_initials: lead.agent_initials || '',
            notes: lead.notes || '',
            property_interest: lead.property_type || '',
            relationship_status: 'New',
            created_by: assignee,
          },
          { onConflict: 'lead_id' }
        );
        if (!error) didWrite = true;
      }
      if (didWrite) emitFollowUpsChanged();
    } catch (err: any) {
      // The lead_id column (added by the 20260807000000 migration) may not
      // exist yet — then the DB trigger owns sync and this is best-effort.
      if (!isSchemaError(err)) {
        // ignore — the DB trigger covers scheduling when available
      }
    }
  },

  async update(id: string, fu: any) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('follow_ups')
      .update(followUpToRow(fu))
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    invalidateCache();
    emitFollowUpsChanged();
    return rowToFollowUp(data);
  },

  async updateStatus(id: string, status: string, completedAt?: string) {
    const supabase = createClient();
    const update: any = { follow_up_status: status };
    if (completedAt) update.completed_at = completedAt;
    const { error } = await supabase.from('follow_ups').update(update).eq('id', id);
    if (error) throw error;
    invalidateCache();
    emitFollowUpsChanged();
  },

  async delete(id: string) {
    const supabase = createClient();
    const { error } = await supabase.from('follow_ups').delete().eq('id', id);
    if (error) throw error;
    invalidateCache();
    emitFollowUpsChanged();
  },
};

function rowToFollowUp(row: any) {
  return {
    id: row.id,
    title: row.title,
    contactName: row.contact_name,
    contactType: row.contact_type,
    contactPhone: row.contact_phone,
    contactEmail: row.contact_email,
    type: row.follow_up_type,
    status: row.follow_up_status,
    priority: row.priority,
    dueDate: row.due_date,
    dueTime: row.due_time,
    agent: row.agent,
    agentInitials: row.agent_initials,
    notes: row.notes,
    propertyInterest: row.property_interest,
    relationshipStatus: row.relationship_status,
    completedAt: row.completed_at,
    createdAt: row.created_at?.split('T')[0] || row.created_at,
    leadId: row.lead_id || '',
  };
}

function followUpToRow(fu: any, userId?: string) {
  const row: any = {
    title: fu.title,
    contact_name: fu.contactName,
    contact_type: fu.contactType,
    contact_phone: fu.contactPhone,
    contact_email: fu.contactEmail,
    follow_up_type: fu.type,
    follow_up_status: fu.status,
    priority: fu.priority,
    due_date: fu.dueDate,
    due_time: fu.dueTime,
    agent: fu.agent,
    agent_initials: fu.agentInitials,
    notes: fu.notes,
    property_interest: fu.propertyInterest,
    relationship_status: fu.relationshipStatus,
    completed_at: fu.completedAt || null,
  };
  if (userId) row.created_by = userId;
  if (fu.leadId) row.lead_id = fu.leadId;
  return row;
}

// ─── TEAM MEMBERS ────────────────────────────────────────────────────────────

export const teamService = {
  async getAll() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('team_members')
        .select('*')
        .order('joined_at', { ascending: true });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map(rowToTeamMember);
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  async create(member: any) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('team_members')
      .insert(teamMemberToRow(member))
      .select()
      .single();
    if (error) throw error;
    invalidateCache();
    return rowToTeamMember(data);
  },

  async update(id: string, member: any) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('team_members')
      .update(teamMemberToRow(member))
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    invalidateCache();
    return rowToTeamMember(data);
  },

  async delete(id: string) {
    const supabase = createClient();
    const { error } = await supabase.from('team_members').delete().eq('id', id);
    if (error) throw error;
    invalidateCache();
  },
};

function rowToTeamMember(row: any) {
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    role: row.role,
    email: row.email,
    phone: row.phone,
    status: row.member_status,
    assignedLeads: row.assigned_leads,
    closedDeals: row.closed_deals,
    conversionRate: Number(row.conversion_rate),
    totalRevenue: Number(row.total_revenue),
    joinedAt: row.joined_at,
  };
}

function teamMemberToRow(member: any) {
  const initials = member.name
    ? member.name
        .split(' ')
        .map((p: string) => p[0])
        .join('')
        .toUpperCase()
        .slice(0, 2)
    : member.initials || '';
  return {
    name: member.name,
    initials,
    role: member.role,
    email: member.email,
    phone: member.phone,
    member_status: member.status,
    joined_at: member.joinedAt,
  };
}

// ─── TEAMS (named groups with members) ───────────────────────────────────────

export const teamsService = {
  async getAll() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('teams')
        .select(
          `
          *,
          leader:user_profiles!teams_leader_id_fkey(id, full_name),
          team_memberships(id)
        `
        )
        .order('created_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map((row: any) => ({
        id: row.id,
        name: row.name,
        description: row.description || '',
        leaderId: row.leader_id,
        leaderName: row.leader?.full_name || null,
        memberCount: row.team_memberships?.length || 0,
        createdAt: row.created_at?.split('T')[0] || row.created_at,
      }));
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  async create(name: string, description: string) {
    const supabase = createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    const { data, error } = await supabase
      .from('teams')
      .insert({ name, description, created_by: user?.id || null })
      .select(`*, leader:user_profiles!teams_leader_id_fkey(id, full_name), team_memberships(id)`)
      .single();
    if (error) throw error;
    invalidateCache();
    return {
      id: data.id,
      name: data.name,
      description: data.description || '',
      leaderId: data.leader_id,
      leaderName: data.leader?.full_name || null,
      memberCount: data.team_memberships?.length || 0,
      createdAt: data.created_at?.split('T')[0] || data.created_at,
    };
  },

  async update(id: string, name: string, description: string) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('teams')
      .update({ name, description })
      .eq('id', id)
      .select(`*, leader:user_profiles!teams_leader_id_fkey(id, full_name), team_memberships(id)`)
      .single();
    if (error) throw error;
    invalidateCache();
    return {
      id: data.id,
      name: data.name,
      description: data.description || '',
      leaderId: data.leader_id,
      leaderName: data.leader?.full_name || null,
      memberCount: data.team_memberships?.length || 0,
      createdAt: data.created_at?.split('T')[0] || data.created_at,
    };
  },

  async delete(id: string) {
    const supabase = createClient();
    const { error } = await supabase.rpc('team_delete', { p_team: id });
    if (error) throw new Error(error.message || 'Could not delete the team.');
    invalidateCache();
  },

  async getMembers(teamId: string) {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('team_memberships')
        .select(
          `
          id,
          user_id,
          is_leader,
          user:user_profiles!team_memberships_user_id_fkey(id, full_name, email, role)
        `
        )
        .eq('team_id', teamId)
        .order('is_leader', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map((row: any) => ({
        id: row.id,
        userId: row.user_id,
        userName: row.user?.full_name || '',
        userEmail: row.user?.email || '',
        userRole: row.user?.role || 'agent',
        isLeader: row.is_leader || false,
      }));
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  // Membership changes run as ONE database transaction (team_* functions) instead of several browser writes that
  // could fail halfway and leave a person in a team on one table and not another. Errors are surfaced, not ignored.
  async addMember(teamId: string, userId: string, isLeader: boolean) {
    const supabase = createClient();
    const { error } = await supabase.rpc('team_add_member', {
      p_team: teamId,
      p_user: userId,
      p_is_leader: isLeader,
    });
    if (error) throw new Error(error.message || 'Could not add the member.');
    invalidateCache();
  },

  async removeMember(teamId: string, userId: string) {
    const supabase = createClient();
    const { error } = await supabase.rpc('team_remove_member', { p_team: teamId, p_user: userId });
    if (error) throw new Error(error.message || 'Could not remove the member.');
    invalidateCache();
  },

  async setLeader(teamId: string, userId: string) {
    const supabase = createClient();
    const { error } = await supabase.rpc('team_set_leader', { p_team: teamId, p_user: userId });
    if (error) throw new Error(error.message || 'Could not change the team leader.');
    invalidateCache();
  },

  /**
   * Users the current user may assign leads to:
   * - Admin/owner: all active users
   * - Team leader: members of teams they lead
   * - Everyone else: themselves only
   */
  async getAssignableUsers() {
    return cachedRead('assignableUsers', async () => {
      const supabase = createClient();
      try {
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (!user) return [];

        const { data: profile } = await supabase
          .from('user_profiles')
          .select('id, full_name, email, role, is_active')
          .eq('id', user.id)
          .single();

        if (!profile) return [];

        const isAdmin = profile.role === 'admin' || profile.role === 'owner' || profile.role === 'limited_admin';

        if (isAdmin) {
          const { data, error } = await supabase
            .from('user_profiles')
            .select('id, full_name, email, role, is_active')
            .eq('is_active', true)
            .order('full_name', { ascending: true });
          if (error) {
            if (isSchemaError(error)) throw error;
            return [];
          }
          return (data || []).map((row: any) => ({
            id: row.id,
            name: row.full_name || row.email,
            role: row.role || 'agent',
          }));
        }

        const { data: leadership, error: leadErr } = await supabase
          .from('team_memberships')
          .select('team_id')
          .eq('user_id', user.id)
          .eq('is_leader', true);
        if (leadErr) {
          if (isSchemaError(leadErr)) throw leadErr;
          return [
            {
              id: profile.id,
              name: profile.full_name || profile.email,
              role: profile.role || 'agent',
            },
          ];
        }

        if (!leadership?.length) {
          return [
            {
              id: profile.id,
              name: profile.full_name || profile.email,
              role: profile.role || 'agent',
            },
          ];
        }

        const teamIds = leadership.map((l: any) => l.team_id);
        const { data: members, error: memErr } = await supabase
          .from('team_memberships')
          .select('user_id, user:user_profiles!team_memberships_user_id_fkey(id, full_name, email, role, is_active)')
          .in('team_id', teamIds);
        if (memErr) {
          if (isSchemaError(memErr)) throw memErr;
          return [];
        }

        const seen = new Set<string>();
        const result: { id: string; name: string; role: string }[] = [];
        for (const row of members || []) {
          const up = (row as any).user;
          if (!up || up.is_active === false || seen.has(up.id)) continue;
          seen.add(up.id);
          result.push({
            id: up.id,
            name: up.full_name || up.email,
            role: up.role || 'agent',
          });
        }
        return result.sort((a, b) => a.name.localeCompare(b.name));
      } catch (err: any) {
        if (isSchemaError(err)) throw err;
        return [];
      }
    });
  },

  /**
   * Per-team performance & profitability + team leader rating.
   * GET /api/teams/performance is RLS-scoped, so non-admins only ever
   * receive the teams they are allowed to see.
   */
  async getPerformance(from?: string, to?: string) {
    try {
      const params = new URLSearchParams();
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const qs = params.toString();
      const res = await fetch(`/api/teams/performance${qs ? `?${qs}` : ''}`, {
        cache: 'no-store',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || 'Failed to load team performance');
      }
      const body = await res.json();
      return {
        teams: body.teams || [],
        canRate: !!body.canRate,
      };
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return { teams: [], canRate: false };
    }
  },

  /** Owner/Admin rates a team leader (1–5) — stored in team_leader_ratings. */
  async rateLeader(teamId: string, leaderId: string, rating: number, comment?: string) {
    const res = await fetch('/api/teams/performance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team_id: teamId, leader_id: leaderId, rating, comment }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error || 'Failed to save rating');
    invalidateCache();
    return body.rating;
  },
};

// ─── PROJECTS ────────────────────────────────────────────────────────────────

export const projectsService = {
  async getAll() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('projects')
        .select('*, developers(id, name)')
        .order('created_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map(rowToProject);
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  async create(project: any, userId: string) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('projects')
      .insert({
        name: project.name,
        developer_id: project.developerId || null,
        project_status: project.status,
        created_by: userId,
        latitude: project.latitude ?? null,
        longitude: project.longitude ?? null,
        radius_m: project.radiusM ?? null,
        pitch_summary: project.pitchSummary ?? '',
        why_buy: project.whyBuy ?? '',
        selling_points: Array.isArray(project.sellingPoints)
          ? project.sellingPoints.filter(Boolean).join('\n')
          : (project.sellingPoints ?? ''),
        image_path: project.imagePath || '',
        location: project.location || '',
        full_description: project.fullDescription || '',
        developer_description: project.developerDescription || '',
        payment_plan_summary: project.paymentPlanSummary || '',
      })
      .select('*, developers(id, name)')
      .single();
    if (error) throw error;
    return rowToProject(data);
  },

  async update(id: string, project: any) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('projects')
      .update({
        name: project.name,
        developer_id: project.developerId || null,
        project_status: project.status,
        latitude: project.latitude ?? null,
        longitude: project.longitude ?? null,
        radius_m: project.radiusM ?? null,
        pitch_summary: project.pitchSummary ?? '',
        why_buy: project.whyBuy ?? '',
        selling_points: Array.isArray(project.sellingPoints)
          ? project.sellingPoints.filter(Boolean).join('\n')
          : (project.sellingPoints ?? ''),
        image_path: project.imagePath || '',
        location: project.location || '',
        full_description: project.fullDescription || '',
        developer_description: project.developerDescription || '',
        payment_plan_summary: project.paymentPlanSummary || '',
      })
      .eq('id', id)
      .select('*, developers(id, name)')
      .single();
    if (error) throw error;
    return rowToProject(data);
  },

  async delete(id: string) {
    const supabase = createClient();
    const { error } = await supabase.from('projects').delete().eq('id', id);
    if (error) throw error;
  },

  /** Upload a cover image into the project-images bucket (client-side). */
  async uploadImage(projectId: string, file: File) {
    const supabase = createClient();
    if (!PROJECT_IMAGE_BUCKET) throw new Error('Storage is not available');
    const safeName = String(file.name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
    const path = `${projectId}/${Date.now()}-${safeName}`;
    const { error: upErr } = await supabase.storage.from(PROJECT_IMAGE_BUCKET).upload(path, file, {
      cacheControl: '3600',
      upsert: false,
    });
    if (upErr) throw upErr;
    return path;
  },

  /** Signed URL so the private cover image is viewable. */
  async getImageUrl(path?: string | null): Promise<string> {
    if (!path) return '';
    const supabase = createClient();
    try {
      const { data, error } = await supabase.storage
        .from(PROJECT_IMAGE_BUCKET)
        .createSignedUrl(path, 60 * 60);
      if (error) throw error;
      return data?.signedUrl || '';
    } catch {
      return '';
    }
  },
};

function splitSellingPoints(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((s) => String(s)).filter(Boolean);
  return String(value || '')
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function rowToProject(row: any) {
  return {
    id: row.id,
    name: row.name,
    developerId: row.developer_id,
    developerName: row.developers?.name || '',
    status: row.project_status,
    createdAt: row.created_at?.split('T')[0] || row.created_at,
    latitude: row.latitude ?? undefined,
    longitude: row.longitude ?? undefined,
    radiusM: row.radius_m ?? 300,
    pitchSummary: row.pitch_summary || '',
    whyBuy: row.why_buy || '',
    sellingPoints: splitSellingPoints(row.selling_points),
    imagePath: row.image_path || '',
    location: row.location || '',
    fullDescription: row.full_description || '',
    developerDescription: row.developer_description || '',
    paymentPlanSummary: row.payment_plan_summary || '',
  };
}

// ─── DEVELOPERS ──────────────────────────────────────────────────────────────

export const developersService = {
  async getAll() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('developers')
        .select('*')
        .order('name', { ascending: true });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map((row: any) => ({
        id: row.id,
        name: row.name,
        isActive: row.is_active,
      }));
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  async create(name: string) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('developers')
      .insert({ name, is_active: true })
      .select()
      .single();
    if (error) throw error;
    return { id: data.id, name: data.name, isActive: data.is_active };
  },

  async update(id: string, name: string, isActive: boolean) {
    const supabase = createClient();
    const { error } = await supabase
      .from('developers')
      .update({ name, is_active: isActive })
      .eq('id', id);
    if (error) throw error;
  },

  async delete(id: string) {
    const supabase = createClient();
    const { error } = await supabase.from('developers').delete().eq('id', id);
    if (error) throw error;
  },
};

// ─── UNITS & UNIT FILES ────────────────────────────────────────────────────────

export interface UnitFile {
  id: string;
  unitId: string;
  fileName: string;
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  kind: string;
  url?: string; // signed URL, populated lazily
}

const UNIT_BUCKET = 'unit-files';
const PROJECT_IMAGE_BUCKET = 'project-images';

function unitRowToUnit(row: any) {
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.projects?.name || '',
    name: row.name,
    unitType: row.unit_type,
    area: Number(row.area || 0),
    floor: Number(row.floor || 0),
    price: Number(row.price || 0),
    paymentPlan: row.payment_plan,
    downPaymentPct: Number(row.down_payment_pct || 0),
    installmentYears: Number(row.installment_years || 0),
    installmentFrequency: Number(row.installment_frequency || 12),
    status: row.status || 'Available',
    imagePath: row.image_path || '',
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Unit + project details used by the lead's recommended-units cards. */
function enrichRecommendedUnit(row: any) {
  return {
    ...unitRowToUnit(row),
    projectImagePath: row.projects?.image_path || '',
    projectSellingPoints: splitSellingPoints(row.projects?.selling_points),
    projectPaymentPlanSummary: row.projects?.payment_plan_summary || '',
  };
}

function unitToRow(unit: any) {
  return {
    project_id: unit.projectId,
    name: unit.name || '',
    unit_type: unit.unitType || '',
    area: unit.area ?? 0,
    floor: unit.floor ?? 0,
    price: unit.price ?? 0,
    payment_plan: unit.paymentPlan || '',
    down_payment_pct: unit.downPaymentPct ?? 0,
    installment_years: unit.installmentYears ?? 0,
    installment_frequency: unit.installmentFrequency ?? 12,
    status: unit.status || 'Available',
    image_path: unit.imagePath || '',
    notes: unit.notes || '',
    created_by: unit.createdBy,
  };
}

export const unitsService = {
  async getAll(projectId?: string) {
    const supabase = createClient();
    try {
      let query = supabase
        .from('units')
        .select('*, unit_files(id), projects(name)')
        .order('name', { ascending: true });
      if (projectId) query = query.eq('project_id', projectId);
      const { data, error } = await query;
      if (error) {
        // projects(name) was added later — retry without the join on
        // databases that have not run the migration yet.
        if (/projects.*(not found|does not exist)|violates/i.test(String(error.message))) {
          let retry: any = supabase
            .from('units')
            .select('*, unit_files(id)')
            .order('name', { ascending: true });
          if (projectId) retry = retry.eq('project_id', projectId);
          const { data: retryData, error: retryError } = await retry;
          if (retryError) {
            if (isSchemaError(retryError)) throw retryError;
            return [];
          }
          return (retryData || []).map((row: any) => ({
            ...unitRowToUnit(row),
            filesCount: Array.isArray(row.unit_files) ? row.unit_files.length : 0,
          }));
        }
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map((row: any) => ({
        ...unitRowToUnit(row),
        filesCount: Array.isArray(row.unit_files) ? row.unit_files.length : 0,
      }));
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  async getById(id: string) {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('units')
        .select('*, unit_files(id), projects(name)')
        .eq('id', id)
        .single();
      if (error) {
        if (isSchemaError(error)) throw error;
        return null;
      }
      return {
        ...unitRowToUnit(data),
        filesCount: Array.isArray(data.unit_files) ? data.unit_files.length : 0,
      };
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return null;
    }
  },

  async create(unit: any, userId?: string) {
    const supabase = createClient();
    if (!unit.projectId) throw new Error('Project is required');
    const { data, error } = await supabase
      .from('units')
      .insert({ ...unitToRow(unit), created_by: userId || null })
      .select()
      .single();
    if (error) throw error;
    invalidateCache();
    return unitRowToUnit(data);
  },

  async update(id: string, unit: any) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('units')
      .update(unitToRow(unit))
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    invalidateCache();
    return unitRowToUnit(data);
  },

  async delete(id: string) {
    const supabase = createClient();
    const { error } = await supabase.from('units').delete().eq('id', id);
    if (error) throw error;
    invalidateCache();
  },

  async getFiles(unitId: string): Promise<UnitFile[]> {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('unit_files')
        .select('*')
        .eq('unit_id', unitId)
        .order('created_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map((row: any) => ({
        id: row.id,
        unitId: row.unit_id,
        fileName: row.file_name,
        filePath: row.file_path,
        mimeType: row.mime_type,
        sizeBytes: Number(row.size_bytes || 0),
        kind: row.kind || 'image',
      }));
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  /** Upload a photo/video/PDF for a unit into the private bucket + metadata row. */
  async uploadFile(unitId: string, file: File) {
    const supabase = createClient();
    if (!UNIT_BUCKET) throw new Error('Storage is not available');
    const safeName = String(file.name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
    const path = `${unitId}/${Date.now()}-${safeName}`;
    const { error: upErr } = await supabase.storage.from(UNIT_BUCKET).upload(path, file, {
      cacheControl: '3600',
      upsert: false,
    });
    if (upErr) throw upErr;
    const lower = (file.name || '').toLowerCase();
    const isPdf = file.type === 'application/pdf' || lower.endsWith('.pdf');
    const isVideo =
      !isPdf && (/^video\//.test(file.type || '') || /\.(mp4|mov|m4v|webm|avi|mkv)$/.test(lower));
    const kind = isPdf ? 'pdf' : isVideo ? 'video' : 'image';
    const { data, error } = await supabase
      .from('unit_files')
      .insert({
        unit_id: unitId,
        file_name: file.name,
        file_path: path,
        mime_type: file.type || 'application/octet-stream',
        size_bytes: file.size,
        kind,
      })
      .select()
      .single();
    if (error) throw error;
    invalidateCache();
    return data;
  },

  /** Remove the storage object + metadata row (best-effort storage delete). */
  async deleteFile(fileId: string) {
    const supabase = createClient();
    const { data: meta } = await supabase
      .from('unit_files')
      .select('file_path')
      .eq('id', fileId)
      .single();
    const { error } = await supabase.from('unit_files').delete().eq('id', fileId);
    if (error) throw error;
    if (meta?.file_path) {
      await supabase.storage.from(UNIT_BUCKET).remove([meta.file_path]);
    }
    invalidateCache();
  },

  /** Get a short-lived signed URL so private unit files are viewable. */
  async getFileUrl(file: UnitFile): Promise<string> {
    const supabase = createClient();
    try {
      const { data, error } = await supabase.storage
        .from(UNIT_BUCKET)
        .createSignedUrl(file.filePath, 60 * 60);
      if (error) throw error;
      return data?.signedUrl || '';
    } catch {
      return '';
    }
  },
};
// ─── RECOMMENDED UNITS (CALCULATOR → LEAD) ──────────────────────────────────

export const recommendedUnitsService = {
  async listByLead(leadId: string) {
    const supabase = createClient();
    const fetchWith = async (select: string) => {
      const { data, error } = await supabase
        .from('lead_recommended_units')
        .select(select)
        .eq('lead_id', leadId)
        .order('created_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map((row: any) => ({
        id: row.id,
        leadId: row.lead_id,
        unitId: row.unit_id,
        createdAt: row.created_at,
        unit: row.unit ? enrichRecommendedUnit(row.unit) : null,
      }));
    };
    try {
      // Selling points / payment plan summary were added later — fall back to
      // the plain join on databases that have not run the migration yet.
      return await fetchWith(
        '*, unit:units(*, projects(name, image_path, selling_points, payment_plan_summary))'
      );
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      try {
        return await fetchWith('*, unit:units(*, projects(name))');
      } catch (err2: any) {
        if (isSchemaError(err2)) throw err2;
        return [];
      }
    }
  },

  async add(leadId: string, unitId: string, userId?: string) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('lead_recommended_units')
      .insert({ lead_id: leadId, unit_id: unitId, created_by: userId || null })
      .select('*')
      .single();
    if (error) throw error;
    // Keep the lead timeline readable.
    await logActivity('Recommended Unit Added', 'lead', leadId, unitId).catch(() => {});
    return data;
  },

  async remove(leadId: string, unitId: string) {
    const supabase = createClient();
    const { error } = await supabase
      .from('lead_recommended_units')
      .delete()
      .eq('lead_id', leadId)
      .eq('unit_id', unitId);
    if (error) throw error;
    await logActivity('Recommended Unit Removed', 'lead', leadId, unitId).catch(() => {});
  },
};

// ─── SITE VISITS (DASHBOARD COUNTS) ────────────────────────────────────────

export const siteVisitsService = {
  /** Scheduled (incl. in-progress) and completed visit counts — best-effort. */
  async getCounts() {
    const supabase = createClient();
    try {
      const [scheduled, completed] = await Promise.all([
        supabase
          .from('site_visits')
          .select('id', { count: 'exact', head: true })
          .in('status', ['scheduled', 'in_progress'])
          .then((r) => (r.error ? 0 : r.count || 0)),
        supabase
          .from('site_visits')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'completed')
          .then((r) => (r.error ? 0 : r.count || 0)),
      ]);
      return { scheduled: Number(scheduled || 0), completed: Number(completed || 0) };
    } catch {
      return { scheduled: 0, completed: 0 };
    }
  },
};

// ─── MESSAGE LOGS (BULK EMAIL / SMS) ────────────────────────────────────────

export const messageLogsService = {
  /** Send one personalized email. payload: {to, name, subject, html} */
  async sendEmail(payload: {
    to: string;
    name?: string;
    subject: string;
    html: string;
    entityType?: string;
    entityId?: string;
  }) {
    const res = await fetch('/api/messages/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        entity_type: payload.entityType,
        entity_id: payload.entityId,
      }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error || 'Failed to send email');
    invalidateCache();
    return body.log;
  },

  /** Send one personalized SMS. payload: {to, name, message} */
  async sendSms(payload: {
    to: string;
    name?: string;
    message: string;
    entityType?: string;
    entityId?: string;
  }) {
    const res = await fetch('/api/messages/sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        entity_type: payload.entityType,
        entity_id: payload.entityId,
      }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error || 'Failed to send SMS');
    invalidateCache();
    return body.log;
  },

  async listByEntity(entityType: string, entityId: string) {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('message_logs')
        .select('*')
        .eq('entity_type', entityType)
        .eq('entity_id', entityId)
        .order('created_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map((row: any) => ({
        id: row.id,
        channel: row.channel,
        recipientName: row.recipient_name,
        recipientPhone: row.recipient_phone,
        recipientEmail: row.recipient_email,
        subject: row.subject,
        message: row.message,
        status: row.status,
        error: row.error,
        createdAt: row.created_at,
      }));
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },
};

export const adminSettingsService = {
  async getAll() {
    const supabase = createClient();

    try {
      const { data, error } = await supabase
        .from('admin_settings')
        .select('*')
        .order('sort_order', { ascending: true });
      if (error) {
        if (isSchemaError(error)) throw error;
        return {};
      }
      const grouped: Record<string, any[]> = {};
      for (const row of data || []) {
        if (!grouped[row.category]) grouped[row.category] = [];
        grouped[row.category].push({
          id: row.id,
          name: row.name,
          color: row.color,
          order: row.sort_order,
          active: row.is_active,
        });
      }
      return grouped;
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return {};
    }
  },

  async create(category: string, item: any) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('admin_settings')
      .insert({
        category,
        name: item.name,
        color: item.color || null,
        sort_order: item.order || 0,
        is_active: item.active !== false,
      })
      .select()
      .single();
    if (error) throw error;
    return {
      id: data.id,
      name: data.name,
      color: data.color,
      order: data.sort_order,
      active: data.is_active,
    };
  },

  async update(id: string, item: any) {
    const supabase = createClient();
    const { error } = await supabase
      .from('admin_settings')
      .update({
        name: item.name,
        color: item.color || null,
        sort_order: item.order || 0,
        is_active: item.active,
      })
      .eq('id', id);
    if (error) throw error;
  },

  async delete(id: string) {
    const supabase = createClient();
    const { error } = await supabase.from('admin_settings').delete().eq('id', id);
    if (error) throw error;
  },
};

// ─── EXPENSES (admin operational costs) ───────────────────────────────────────

export interface Expense {
  id: string;
  title: string;
  category: string;
  amount: number;
  expense_date: string;
  notes: string;
  created_at: string;
}

export const expensesService = {
  async getAll(filters?: { from?: string; to?: string; category?: string }) {
    const params = new URLSearchParams();
    if (filters?.from) params.set('from', filters.from);
    if (filters?.to) params.set('to', filters.to);
    if (filters?.category && filters.category !== 'All') params.set('category', filters.category);
    const qs = params.toString();
    const res = await fetch(`/api/expenses${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      const err: any = new Error(j?.error || `Failed to load expenses (${res.status})`);
      if (j?.notInitialized) err.notInitialized = true;
      throw err;
    }
    const j = await res.json();
    if (j?.notInitialized) {
      const err: any = new Error('Expenses table not initialized yet');
      err.notInitialized = true;
      throw err;
    }
    return j.expenses || [];
  },

  async create(input: Partial<Expense>) {
    const res = await fetch('/api/expenses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw new Error(j?.error || 'Failed to save expense');
    return j.expense;
  },

  async update(id: string, input: Partial<Expense>) {
    const res = await fetch(`/api/expenses/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw new Error(j?.error || 'Failed to update expense');
    return j.expense;
  },

  async delete(id: string) {
    const res = await fetch(`/api/expenses/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      throw new Error(j?.error || 'Failed to delete expense');
    }
  },
};

// ─── USERS (user_profiles) ────────────────────────────────────────────────────

export const usersService = {
  async getAll() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('user_profiles')
        .select('*, admin:user_profiles!user_profiles_admin_id_fkey(id, full_name)')
        .order('created_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) {
          // admin_id migration not applied yet — fall back to a plain read.
          return this.getAllPlain();
        }
        return [];
      }
      return (data || []).map(rowToUserProfile);
    } catch (err: any) {
      if (isSchemaError(err)) return this.getAllPlain();
      return [];
    }
  },

  async getAllPlain() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('user_profiles')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map(rowToUserProfile);
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  /** Only admins/owners (used by the "assigned admin" selector + lead routing). */
  async getAdmins() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('user_profiles')
        .select('*, admin:user_profiles!user_profiles_admin_id_fkey(id, full_name)')
        .in('role', ['admin', 'owner'])
        .order('full_name', { ascending: true });
      if (error) {
        if (isSchemaError(error)) {
          const { data: plain } = await supabase
            .from('user_profiles')
            .select('*')
            .in('role', ['admin', 'owner'])
            .order('full_name', { ascending: true });
          return (plain || []).map(rowToUserProfile);
        }
        return [];
      }
      return (data || []).map(rowToUserProfile);
    } catch (err: any) {
      if (isSchemaError(err)) {
        const { data: plain } = await supabase
          .from('user_profiles')
          .select('*')
          .in('role', ['admin', 'owner'])
          .order('full_name', { ascending: true });
        return (plain || []).map(rowToUserProfile);
      }
      return [];
    }
  },

  /**
   * Create a user via the admin API route. The backend validates the payload,
   * enforces uniqueness, and provisions the auth account + profile in one call.
   */
  async createUser(payload: {
    fullName: string;
    email: string;
    password: string;
    role?: string;
    code?: string;
    adminId?: string | null;
  }) {
    const res = await fetch('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let message = `Failed to create user (${res.status})`;
      let fields: Record<string, string> | undefined;
      try {
        const body = await res.json();
        if (body?.error) message = body.error;
        if (body?.fields) fields = body.fields;
      } catch {
        /* ignore parse errors */
      }
      const err: any = new Error(message);
      err.status = res.status;
      if (fields) err.fields = fields;
      throw err;
    }
    const data = await res.json();
    if (!data?.user || typeof data.user !== 'object') {
      // The user was created server-side but we could not read its profile
      // back (e.g. optional admin_id/agent_code columns not migrated yet).
      // This is not a failure — surface a minimal profile so the admin list
      // still refreshes instead of showing a confusing error.
      return {
        id: data?.user?.id ?? '',
        email: payload.email,
        fullName: payload.fullName,
        phone: '',
        role: payload.role || 'agent',
        brokerageName: '',
        isActive: true,
        createdAt: new Date().toISOString(),
        agentCode: payload.code || '',
        adminId: payload.adminId || null,
      } as any;
    }
    return rowToUserProfile(data.user);
  },

  async update(
    id: string,
    updates: {
      fullName?: string;
      phone?: string;
      role?: string;
      teamId?: string | null;
      isActive?: boolean;
    }
  ) {
    const res = await fetch(`/api/admin/users`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id,
        fullName: updates.fullName,
        phone: updates.phone,
        role: updates.role,
        teamId: updates.teamId,
        isActive: updates.isActive,
      }),
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const err: any = new Error(errBody?.error || `Failed to update user (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const { user } = await res.json();
    invalidateCache();
    return rowToUserProfile(user);
  },

  /** Admin sets a user's base salary for payroll (user_profiles.base_salary). */
  async updateSalary(id: string, baseSalary: number) {
    // user_profiles RLS only allows users to update their own row, so the
    // write must go through the service-role API route.
    const res = await fetch(`/api/admin/users/${encodeURIComponent(id)}/salary`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseSalary: Number(baseSalary) || 0 }),
    });
    if (!res.ok) {
      let message = `Failed to update salary (${res.status})`;
      try {
        const body = await res.json();
        if (body?.error) message = body.error;
      } catch {
        /* ignore */
      }
      throw new Error(message);
    }
    invalidateCache();
  },

  async delete(id: string) {
    const supabase = createClient();
    // The anon client cannot delete from auth.users (service-role only), so
    // deactivation is the supported "remove" action. Hard deletion is handled
    // server-side via /api/admin/users if ever needed.
    const { error: updateErr } = await supabase
      .from('user_profiles')
      .update({ is_active: false })
      .eq('id', id);
    if (updateErr) throw updateErr;
    invalidateCache();
  },

  async sendPasswordReset(email: string) {
    const supabase = createClient();
    const base =
      process.env.NEXT_PUBLIC_SITE_URL ||
      (typeof window !== 'undefined' ? window.location.origin : '');
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${base}/auth/callback?next=/reset-password`,
    });
    if (error) throw error;
  },

  /** Admin sets a new password for a user (secure, server-side, never logged). */
  async changePassword(id: string, password: string, confirmPassword: string) {
    const res = await fetch(`/api/admin/users/${encodeURIComponent(id)}/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, confirmPassword }),
    });
    if (!res.ok) {
      let message = `Failed to change password (${res.status})`;
      try {
        const body = await res.json();
        if (body?.error) message = body.error;
      } catch {
        /* ignore parse errors */
      }
      throw new Error(message);
    }
  },

  async inviteUser(email: string, fullName: string, role: string) {
    const supabase = createClient();
    // Use signUp with a random password — user will reset via email
    const tempPassword = Math.random().toString(36).slice(-12) + 'A1!';
    const { data, error } = await supabase.auth.signUp({
      email,
      password: tempPassword,
      options: {
        data: { full_name: fullName, role },
        emailRedirectTo: `${process.env.NEXT_PUBLIC_SITE_URL}/sign-up-login`,
      },
    });
    if (error) throw error;
    // Update profile with role
    if (data.user) {
      await supabase
        .from('user_profiles')
        .upsert(
          { id: data.user.id, email, full_name: fullName, role, is_active: true },
          { onConflict: 'id' }
        );
    }
    return data.user;
  },
};

function rowToUserProfile(row: any) {
  const admin = Array.isArray(row.admin) ? row.admin[0] : row.admin;
  const fullName = typeof row.full_name === 'string' ? row.full_name : row.full_name?.full_name || '';
  return {
    id: row.id,
    email: row.email,
    fullName,
    phone: row.phone || '',
    role: row.role || 'agent',
    brokerageName: row.brokerage_name || '',
    avatarUrl: row.avatar_url || '',
    isActive: row.is_active !== false,
    teamId: row.team_id || null,
    agentCode: row.agent_code || '',
    adminId: row.admin_id || null,
    adminName: typeof admin?.full_name === 'string' ? admin.full_name : null,
    baseSalary: Number(row.base_salary ?? 0),
    hireDate: row.hire_date || null,
    employmentStatus: row.employment_status || 'active',
    createdAt: row.created_at?.split('T')[0] || row.created_at,
  };
}

// ─── LEAD COMMENTS ────────────────────────────────────────────────────────────

export const leadCommentsService = {
  async getByLead(leadId: string) {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('lead_comments')
        .select(
          `
          id,
          body,
          created_at,
          user_id,
          author:user_profiles!lead_comments_user_id_fkey(id, full_name, email)
        `
        )
        .eq('lead_id', leadId)
        .order('created_at', { ascending: true });
      if (error) throw error;
      return (data || []).map((row: any) => ({
        id: row.id,
        body: row.body,
        userId: row.user_id,
        authorName: row.author?.full_name || row.author?.email || 'Unknown',
        createdAt: row.created_at,
      }));
    } catch (err: any) {
      throw err;
    }
  },

  async create(leadId: string, body: string, userId: string) {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('lead_comments')
      .insert({ lead_id: leadId, body: body.trim(), user_id: userId })
      .select(
        `
        id,
        body,
        created_at,
        user_id,
        author:user_profiles!lead_comments_user_id_fkey(id, full_name, email)
      `
      )
      .single();
    if (error) throw error;
    // Resilient fallback: ensure leads table records the action immediately
    try {
      await supabase
        .from('leads')
        .update({
          last_action_at: new Date().toISOString(),
          last_action_by: userId,
          last_activity_at: new Date().toISOString(),
        })
        .eq('id', leadId);
    } catch {}
    return {
      id: data.id,
      body: data.body,
      userId: data.user_id,
      authorName:
        (data as any).author?.full_name || (data as any).author?.email || 'Unknown',
      createdAt: data.created_at,
    };
  },

  async delete(id: string) {
    const supabase = createClient();
    const { error } = await supabase.from('lead_comments').delete().eq('id', id);
    if (error) throw error;
  },
};

// ─── CUSTOMERS (Won leads) ────────────────────────────────────────────────────

export const customersService = {
  async getAll() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('leads')
        .select('*')
        .eq('lead_status', 'Won')
        .order('updated_at', { ascending: false });
      if (error) {
        if (isSchemaError(error)) throw error;
        return [];
      }
      return (data || []).map(rowToCustomer);
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return [];
    }
  },

  async getStats() {
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from('leads')
        .select('lead_status, budget_max, source, property_type')
        .eq('lead_status', 'Won');
      if (error) {
        if (isSchemaError(error)) throw error;
        return { total: 0, totalRevenue: 0, bySource: {}, byPropertyType: {} };
      }
      const rows = data || [];
      const totalRevenue = rows.reduce((sum: number, r: any) => sum + Number(r.budget_max || 0), 0);
      const bySource: Record<string, number> = {};
      const byPropertyType: Record<string, number> = {};
      rows.forEach((r: any) => {
        if (r.source) bySource[r.source] = (bySource[r.source] || 0) + 1;
        if (r.property_type)
          byPropertyType[r.property_type] = (byPropertyType[r.property_type] || 0) + 1;
      });
      return { total: rows.length, totalRevenue, bySource, byPropertyType };
    } catch (err: any) {
      if (isSchemaError(err)) throw err;
      return { total: 0, totalRevenue: 0, bySource: {}, byPropertyType: {} };
    }
  },
};

function rowToCustomer(row: any) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    phone2: row.phone2 || '',
    assignedAt: row.assigned_at || null,
    createdAtIso: row.created_at || null,
    email: row.email,
    propertyType: row.property_type,
    budgetMin: Number(row.budget_min),
    budgetMax: Number(row.budget_max),
    source: row.source,
    leadSourceId: row.lead_source_id || null,
    agent: row.agent,
    agentInitials: row.agent_initials,
    location: row.location,
    developer: row.developer,
    project: row.project,
    notes: row.notes,
    lastContact: row.last_contact,
    createdAt: row.created_at?.split('T')[0] || row.created_at,
    updatedAt: row.updated_at?.split('T')[0] || row.updated_at,
  };
}

// ─── REPORTS ─────────────────────────────────────────────────────────────────

export const reportsService = {
  getSummary(from?: string, to?: string) {
    // When a date range is requested, cache under a range-scoped key so the
    // all-time callers (dashboard charts) never share stale scoped data.
    const key = from && to ? `reportsSummary:${from}:${to}` : 'reportsSummary';
    return cachedRead(key, () => fetchReportsSummary(from, to));
  },

  async getCallsMatrix(filters: {
    from?: string;
    to?: string;
    agent?: string;
    teamLeader?: string;
    team?: string;
    project?: string;
    campaign?: string;
    source?: string;
    stage?: string;
  }) {
    const params = new URLSearchParams();
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    if (filters.agent) params.set('agent', filters.agent);
    if (filters.teamLeader) params.set('teamLeader', filters.teamLeader);
    if (filters.team) params.set('team', filters.team);
    if (filters.project) params.set('project', filters.project);
    if (filters.campaign) params.set('campaign', filters.campaign);
    if (filters.source) params.set('source', filters.source);
    if (filters.stage) params.set('stage', filters.stage);
    const qs = params.toString();
    const res = await fetch(`/api/reports/calls-matrix${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
    if (!res.ok) {
      const err: any = new Error(`Failed to load calls matrix (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  },

  async getActivity(from: string, to: string) {
    const res = await fetch(
      `/api/reports/activity?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      { cache: 'no-store' }
    );
    if (!res.ok) throw new Error(`Failed to load activity report (${res.status})`);
    return res.json();
  },

  async getAttendanceReport(from: string, to: string) {
    const res = await fetch(
      `/api/attendance/report?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      { cache: 'no-store' }
    );
    if (!res.ok) throw new Error(`Failed to load attendance report (${res.status})`);
    return res.json();
  },

  async getGoalsSummary(from: string, to: string) {
    const params = new URLSearchParams();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    const res = await fetch(`/api/reports/goals-summary?${params.toString()}`, { cache: 'no-store' });
    if (!res.ok) {
      const err: any = new Error(`Failed to load goals summary (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  },
};

async function fetchReportsSummary(from?: string, to?: string) {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  const qs = params.toString();
  const res = await fetch(`/api/reports/summary${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
  if (!res.ok) {
    const err: any = new Error(`Failed to load report data (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
