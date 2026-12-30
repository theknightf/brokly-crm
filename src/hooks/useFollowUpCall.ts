'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { leadsService } from '@/lib/services/crmService';
import type { Lead } from '@/app/leads-management/components/mockLeads';

type Pending = { id: string; secondary: boolean; at: number };
const MAX_AGE = 2 * 60 * 60 * 1000;

// Safari may discard the PWA while the dialer is open. Store no contact data.
export function useFollowUpCall(userId?: string) {
  const key = userId ? 'brokly:follow-up-call:' + userId : '';
  const active = useRef<Pending | null>(null);
  const pending = useRef<Pending | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [lead, setLead] = useState<Lead | null>(null);

  const close = useCallback(() => {
    active.current = pending.current = null;
    if (timer.current) clearTimeout(timer.current);
    setLead(null);
    try {
      if (key) sessionStorage.removeItem(key);
    } catch {
      /* private browsing */
    }
  }, [key]);

  const reveal = useCallback(async () => {
    const call = pending.current;
    if (!call || document.visibilityState !== 'visible') return;
    pending.current = null;
    if (timer.current) clearTimeout(timer.current);
    if (!call.id || !Number.isFinite(call.at) || Date.now() - call.at > MAX_AGE) {
      close();
      return;
    }
    // Recheck visibility under the signed-in user's RLS after a reassignment.
    const current = await leadsService.getById(call.id).catch(() => null);
    if (active.current !== call) return;
    if (!current) {
      pending.current = call;
      toast.error('Lead unavailable. Check your connection and return to Follow-ups.');
      return;
    }
    if (document.visibilityState !== 'visible') {
      pending.current = call;
      return;
    }
    setLead(call.secondary ? { ...current, phone: current.phone2 || '' } : current);
  }, [close]);

  useEffect(() => {
    setLead(null);
    if (!key) return;
    try {
      const saved = sessionStorage.getItem(key);
      if (saved) {
        pending.current = active.current = JSON.parse(saved);
        void reveal();
      }
    } catch {
      /* still works in memory */
    }
    document.addEventListener('visibilitychange', reveal);
    window.addEventListener('pageshow', reveal);
    window.addEventListener('focus', reveal);
    window.addEventListener('online', reveal);
    return () => {
      document.removeEventListener('visibilitychange', reveal);
      window.removeEventListener('pageshow', reveal);
      window.removeEventListener('focus', reveal);
      window.removeEventListener('online', reveal);
      if (timer.current) clearTimeout(timer.current);
      pending.current = active.current = null;
    };
  }, [key, reveal]);

  const dial = useCallback(
    (id: string, phone: string, secondary = false) => {
      const tel = phone.replace(/[^0-9+,]/g, '');
      if (!key || !id || !/\d/.test(tel)) return;
      const call = { id, secondary, at: Date.now() };
      active.current = pending.current = call;
      try {
        sessionStorage.setItem(key, JSON.stringify(call));
      } catch {
        /* memory fallback */
      }
      if (timer.current) clearTimeout(timer.current);
      // Some browsers hand off tel: without a visibility change.
      timer.current = setTimeout(reveal, 1500);
      window.location.href = 'tel:' + tel;
    },
    [key, reveal]
  );

  return { lead, dial, close };
}
