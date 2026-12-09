'use client';
import { useCallback, useState } from 'react';

/**
 * useState that is mirrored in one URL query param, for dashboard filters (period, team, agent...).
 * Opening a profile and pressing Back then restores the page as it was, and a refresh keeps it too.
 *
 * - Reads the param once on first render (window.location, so it needs no <Suspense> boundary).
 * - Writes with history.replaceState: no new history entries, no re-render of the route, no scroll jump.
 * - A value equal to the default (or null) is removed from the URL.
 * - `allowed` rejects unknown values from a hand-edited URL.
 */
export function useUrlParam<T extends string | null>(key: string, def: T, allowed?: readonly string[]): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    if (typeof window === 'undefined') return def;
    const raw = new URLSearchParams(window.location.search).get(key);
    if (raw == null || raw === '') return def;
    if (allowed && !allowed.includes(raw)) return def;
    return raw as T;
  });

  const set = useCallback(
    (v: T) => {
      setValue(v);
      if (typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      if (v == null || v === '' || v === def) url.searchParams.delete(key);
      else url.searchParams.set(key, v);
      window.history.replaceState(window.history.state, '', url.toString());
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, def]
  );

  return [value, set];
}
