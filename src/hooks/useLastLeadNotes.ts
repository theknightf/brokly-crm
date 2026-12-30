'use client';

import { useEffect, useRef, useState } from 'react';
import { LEAD_NOTE_CHANGED } from '@/lib/leadNotes';
import { createClient } from '@/lib/supabase/client';

type Note = { at: string; preview: string };
type Notes = Record<string, Note>;

// Share one RLS-scoped batch between mobile cards and table rows. Retain only
// the visible page, and don't re-read earlier rows when the list expands.
export function useLastLeadNotes(ids: string[], viewer?: string): Notes {
  const visible = ids.join(',');
  const [state, setState] = useState<{ viewer?: string; notes: Notes }>({ notes: {} });
  const cache = useRef<Notes>({});

  useEffect(() => {
    cache.current = {};
    setState({ viewer, notes: {} });
  }, [viewer]);

  useEffect(() => {
    if (!viewer) return;
    const current = new Set(visible.split(',').filter(Boolean));
    let alive = true;
    const pending = new Set<string>();
    const requests = new Map<string, number>();
    let timer: ReturnType<typeof setTimeout>;
    let version = 0;
    const retained: Notes = {};
    for (const id of current) {
      if (cache.current[id]) retained[id] = cache.current[id];
      else pending.add(id);
    }
    cache.current = retained;
    setState({ viewer, notes: retained });

    async function load() {
      if (!pending.size) return;
      const batch = [...pending];
      pending.clear();
      const request = ++version;
      for (const id of batch) requests.set(id, request);
      const { data, error } = await Promise.resolve(
        createClient().rpc('lead_last_notes', { p_ids: batch })
      ).catch(() => ({ data: null, error: true }));
      if (!alive || error) return;
      const next = { ...cache.current };
      for (const id of batch) {
        if (requests.get(id) === request) next[id] = { at: '', preview: '' };
      }
      for (const row of data || []) {
        if (requests.get(row.lead_id) === request) {
          next[row.lead_id] = { at: row.last_note_at, preview: row.preview || '' };
        }
      }
      cache.current = next;
      setState({ viewer, notes: next });
    }

    const refresh = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (!current.has(id)) return;
      cache.current = { ...cache.current };
      delete cache.current[id];
      requests.delete(id);
      pending.add(id);
      clearTimeout(timer);
      timer = setTimeout(load, 80);
    };
    window.addEventListener(LEAD_NOTE_CHANGED, refresh);
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener(LEAD_NOTE_CHANGED, refresh);
    };
  }, [viewer, visible]);

  return state.viewer === viewer ? state.notes : {};
}
