'use client';
import { useEffect, useRef, useState } from 'react';
import { RESUME_EVENT } from '@/lib/supabase/client';
import { brokly } from '@/lib/pwa/broklyRuntime';

/** Screens that already reload themselves when the app comes back (they listen to RESUME_EVENT or visibilitychange). */
const SELF_REFRESHING = ['/leads-management', '/workspace', '/pwa-dashboard', '/follow-ups'];

/**
 * A key that changes when the app comes back after a while, so the page content is mounted again and loads fresh data.
 * It never changes while something is typed or a dialog is open: that would throw the input away.
 */
export function useResumeKey(pathname: string): number {
  const [key, setKey] = useState(0);
  const path = useRef(pathname);
  path.current = pathname;
  useEffect(() => {
    const onResume = () => {
      if (SELF_REFRESHING.some((p) => path.current === p || path.current.startsWith(`${p}/`)))
        return;
      if (!brokly()?.isBusy()) setKey((k) => k + 1);
    };
    window.addEventListener(RESUME_EVENT, onResume);
    return () => window.removeEventListener(RESUME_EVENT, onResume);
  }, []);
  return key;
}
