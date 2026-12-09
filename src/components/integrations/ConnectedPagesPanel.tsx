'use client';
import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Facebook, Instagram, Loader2, RefreshCw, Unplug } from 'lucide-react';
import { toast } from 'sonner';

/**
 * Facebook / Instagram connections.
 *  mode="agent": the signed-in agent connects and manages their OWN pages (Settings → Integrations).
 *  mode="admin": every agent's pages, with status, last event, lead count; disconnect or reassign (Admin → Connected pages).
 * Also reachable from the Flutter app by opening /settings?tab=integrations in a web view.
 */

type Conn = {
  id: string;
  user_id: string;
  platform: 'facebook' | 'instagram';
  external_id: string;
  page_name: string;
  status: 'active' | 'token_expired' | 'disconnected';
  last_error: string | null;
  connected_at: string;
  last_event_at: string | null;
  owner: string | null;
  leads: number;
};
type PickItem = { kind: 'facebook' | 'instagram'; external_id: string; name: string; state: 'available' | 'mine' | 'taken'; owner: string | null };
type Agent = { id: string; full_name: string | null; email: string | null };

const ERRORS: Record<string, string> = {
  cancelled: 'The Facebook login was cancelled. Nothing was connected.',
  state: 'The login could not be verified (it may have taken too long). Please try again.',
  failed: 'Facebook did not accept the login. Please try again.',
};

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

export default function ConnectedPagesPanel({ mode }: { mode: 'agent' | 'admin' }) {
  const [conns, setConns] = useState<Conn[] | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [session, setSession] = useState<string | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/meta/connections${mode === 'admin' ? '?scope=all' : ''}`, { cache: 'no-store' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(json?.error || 'Could not load connections');
      setConns([]);
      return;
    }
    setConns(json.connections || []);
  }, [mode]);

  useEffect(() => {
    void load();
  }, [load]);

  // Coming back from Facebook: ?meta_session=… opens the page picker, ?meta_error=… shows what went wrong.
  useEffect(() => {
    if (mode !== 'agent') return;
    const p = new URLSearchParams(window.location.search);
    const s = p.get('meta_session');
    const e = p.get('meta_error');
    if (s) setSession(s);
    if (e) setMetaError(ERRORS[e] || ERRORS.failed);
    if (s || e) {
      p.delete('meta_session');
      p.delete('meta_error');
      const qs = p.toString();
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
    }
  }, [mode]);

  useEffect(() => {
    if (mode !== 'admin') return;
    fetch('/api/employees/list-simple')
      .then((r) => r.json())
      .then((j) => setAgents(j.users || []))
      .catch(() => {});
  }, [mode]);

  const disconnect = async (c: Conn) => {
    if (!window.confirm(`Disconnect "${c.page_name}"? Leads from this page will stop coming in and its access token is deleted.`)) return;
    setBusy(c.id);
    const res = await fetch(`/api/meta/connections/${c.id}`, { method: 'DELETE' });
    const json = await res.json().catch(() => ({}));
    setBusy(null);
    if (!res.ok) return void toast.error(json?.error || 'Could not disconnect');
    toast.success(json.unsubscribed === false ? 'Disconnected (Facebook could not be reached to unsubscribe; the token was deleted)' : 'Disconnected');
    void load();
  };

  const reassign = async (c: Conn, userId: string) => {
    if (!userId || userId === c.user_id) return;
    const to = agents.find((a) => a.id === userId)?.full_name || 'this agent';
    if (!window.confirm(`Give "${c.page_name}" to ${to}? New leads from it will go to them.`)) return;
    setBusy(c.id);
    const res = await fetch(`/api/meta/connections/${c.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId }) });
    const json = await res.json().catch(() => ({}));
    setBusy(null);
    if (!res.ok) return void toast.error(json?.error || 'Could not reassign');
    toast.success('Reassigned');
    void load();
  };

  return (
    <div className="space-y-5">
      {mode === 'agent' && (
        <div className="card-base space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="me-auto">
              <h2 className="text-base font-bold text-foreground">Facebook &amp; Instagram</h2>
              <p className="text-xs text-muted-foreground">Connect your own Pages and Instagram Business accounts. Leads from them come straight to you.</p>
            </div>
            <a href="/api/meta/connect" className="btn-primary inline-flex h-11 items-center gap-2">
              <Facebook size={16} /> Connect Facebook / Instagram
            </a>
          </div>
          <p className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            Personal Facebook profiles are NOT supported. Only Facebook Pages and Instagram Business / Creator accounts can be connected.
          </p>
          {metaError && <p className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-600">{metaError}</p>}
        </div>
      )}

      {mode === 'agent' && session && (
        <PagePicker
          session={session}
          onDone={() => {
            setSession(null);
            void load();
          }}
        />
      )}

      <div className="card-base !p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-4 py-3 text-start">Page / account</th>
                {mode === 'admin' && <th className="px-4 py-3 text-start">Agent</th>}
                <th className="px-4 py-3 text-start">Status</th>
                <th className="px-4 py-3 text-start">Last event</th>
                <th className="px-4 py-3 text-end">Leads</th>
                <th className="px-4 py-3 text-end" />
              </tr>
            </thead>
            <tbody>
              {conns === null ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                    <Loader2 className="mx-auto animate-spin" />
                  </td>
                </tr>
              ) : conns.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                    {mode === 'agent' ? 'No pages connected yet.' : 'No agent has connected a page yet.'}
                  </td>
                </tr>
              ) : (
                conns.map((c) => (
                  <tr key={c.id} className="border-t border-border">
                    <td className="px-4 py-3">
                      <span className="flex items-center gap-2 font-semibold text-foreground">
                        {c.platform === 'instagram' ? <Instagram size={15} className="text-pink-500" /> : <Facebook size={15} className="text-blue-600" />}
                        <span dir="auto">{c.page_name}</span>
                      </span>
                      <span className="block text-[11px] text-muted-foreground">Connected {when(c.connected_at)}</span>
                    </td>
                    {mode === 'admin' && <td className="px-4 py-3 text-foreground">{c.owner || '—'}</td>}
                    <td className="px-4 py-3">
                      {c.status === 'active' ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 size={12} /> Active
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2.5 py-1 text-xs font-semibold text-red-600" title={c.last_error || undefined}>
                          <AlertTriangle size={12} /> Token expired
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">{when(c.last_event_at)}</td>
                    <td className="px-4 py-3 text-end font-bold tabular-nums">{c.leads}</td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {c.status === 'token_expired' && mode === 'agent' && (
                          <a href="/api/meta/connect" className="btn-primary inline-flex h-9 items-center gap-1.5 text-xs">
                            <RefreshCw size={13} /> Reconnect
                          </a>
                        )}
                        {mode === 'admin' && (
                          <select
                            aria-label="Reassign to"
                            className="input-base h-9 text-xs"
                            value=""
                            disabled={busy === c.id}
                            onChange={(e) => void reassign(c, e.target.value)}
                          >
                            <option value="">Reassign to…</option>
                            {agents
                              .filter((a) => a.id !== c.user_id)
                              .map((a) => (
                                <option key={a.id} value={a.id}>
                                  {a.full_name || a.email}
                                </option>
                              ))}
                          </select>
                        )}
                        <button
                          type="button"
                          onClick={() => void disconnect(c)}
                          disabled={busy === c.id}
                          className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold text-foreground hover:bg-muted disabled:opacity-50"
                        >
                          {busy === c.id ? <Loader2 size={13} className="animate-spin" /> : <Unplug size={13} />} Disconnect
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** Step 2 after Facebook login: choose which pages / Instagram accounts to connect. */
function PagePicker({ session, onDone }: { session: string; onDone: () => void }) {
  const [items, setItems] = useState<PickItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch(`/api/meta/pages?session=${encodeURIComponent(session)}`, { cache: 'no-store' })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j?.error || 'Could not load your pages');
        setItems(j.items || []);
        setPicked(new Set((j.items || []).filter((i: PickItem) => i.state === 'available').map((i: PickItem) => i.external_id)));
      })
      .catch((e) => setError(e.message));
  }, [session]);

  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const save = async () => {
    setSaving(true);
    const res = await fetch('/api/meta/pages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session, ids: Array.from(picked) }) });
    const json = await res.json().catch(() => ({}));
    setSaving(false);
    if (!res.ok) return void toast.error(json?.error || 'Could not connect');
    const results: { external_id: string; ok: boolean; error?: string; owner?: string }[] = json.results || [];
    const failed = results.filter((r) => !r.ok);
    const okCount = results.length - failed.length;
    if (okCount) toast.success(`${okCount} connected`);
    for (const f of failed) {
      const name = items?.find((i) => i.external_id === f.external_id)?.name || f.external_id;
      toast.error(`${name}: ${f.error}${f.owner ? ` (${f.owner})` : ''}`);
    }
    if (!failed.length) onDone();
    else void 0; // stay open: the session is kept, so the picks can be adjusted
  };

  return (
    <div className="card-base space-y-3">
      <h3 className="text-base font-bold text-foreground">Choose what to connect</h3>
      {error ? (
        <p className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-600">{error}</p>
      ) : items === null ? (
        <Loader2 className="animate-spin text-muted-foreground" />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Facebook returned no Pages for your login. You must be an admin of a Facebook Page (personal profiles are not supported) and tick that Page in the Facebook dialog.
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {items.map((i) => {
            const disabled = i.state !== 'available';
            return (
              <li key={i.external_id} className={`flex items-center gap-3 px-4 py-3 ${disabled ? 'opacity-70' : ''}`}>
                <input type="checkbox" className="h-4 w-4" checked={picked.has(i.external_id)} disabled={disabled} onChange={() => toggle(i.external_id)} aria-label={i.name} />
                {i.kind === 'instagram' ? <Instagram size={16} className="text-pink-500" /> : <Facebook size={16} className="text-blue-600" />}
                <span className="me-auto font-semibold text-foreground" dir="auto">{i.name}</span>
                {i.state === 'mine' && <span className="text-xs text-muted-foreground">Already connected by you</span>}
                {i.state === 'taken' && <span className="text-xs font-semibold text-red-600">Already connected by {i.owner}. Ask an admin to reassign it.</span>}
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onDone} className="btn-secondary h-10">
          Cancel
        </button>
        <button type="button" onClick={() => void save()} disabled={saving || picked.size === 0} className="btn-primary inline-flex h-10 items-center gap-2 disabled:opacity-50">
          {saving && <Loader2 size={14} className="animate-spin" />} Connect {picked.size || ''} selected
        </button>
      </div>
    </div>
  );
}
