'use client';
import { useCallback, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

/**
 * Keeps page state in the address bar (?key=value) so back / forward / refresh restore it.
 * Values equal to their default are removed from the URL. Updates use router.replace (no history spam,
 * no scroll jump); pass { push: true } to create a history entry (e.g. when opening a drill-down).
 *
 * const [state, setState] = useUrlState({ from: '', to: '', page: '1' });
 */
export function useUrlState<T extends Record<string, string>>(defaults: T) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const defaultsKey = JSON.stringify(defaults);

  const state = useMemo(() => {
    const out: Record<string, string> = {};
    for (const k of Object.keys(defaults)) out[k] = params.get(k) ?? defaults[k];
    return out as T;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, defaultsKey]);

  const setState = useCallback(
    (patch: Partial<T>, opts?: { push?: boolean }) => {
      // Read the live address bar so two quick updates never overwrite each other.
      const next = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : params.toString());
      for (const [k, v] of Object.entries(patch)) {
        const value = v == null ? '' : String(v);
        if (value === '' || value === defaults[k]) next.delete(k);
        else next.set(k, value);
      }
      const qs = next.toString();
      const url = qs ? `${pathname}?${qs}` : pathname;
      if (opts?.push) router.push(url, { scroll: false });
      else router.replace(url, { scroll: false });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [router, pathname, params, defaultsKey]
  );

  return [state, setState] as const;
}
