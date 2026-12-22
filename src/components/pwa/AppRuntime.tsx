'use client';
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { useLanguage } from '@/contexts/LanguageContext';
import { brokly } from '@/lib/pwa/broklyRuntime';
import { readLastRoute, saveLastRoute } from '@/lib/lastRoute';
import { canOpenRoute } from '@/lib/routeAccess';
import { isStandaloneApp } from '@/hooks/usePwaAgentRestriction';
import { requestDataRefresh } from '@/lib/supabase/client';

const STUCK_AFTER_MS = 20_000;
const POLL_MS = 2_000;

/** A skeleton or page-size spinner on screen. Small "live" dots and button spinners do not count. */
function isLoadingVisible(): boolean {
  const nodes = document.querySelectorAll<HTMLElement>(
    'main .animate-pulse, main .animate-spin, [data-app-loading]'
  );
  for (const el of Array.from(nodes)) {
    if (el.closest('button')) continue;
    const box = el.getBoundingClientRect();
    const spinner = el.classList.contains('animate-spin');
    if (spinner ? box.width < 20 : box.width < 60 || box.height < 12) continue;
    if (!spinner && el.textContent?.trim()) continue;
    return true;
  }
  return false;
}

/**
 * App-wide pieces that need React:
 *  - remembers the last page per user and reopens it on a cold launch from the Home Screen icon;
 *  - offers a Retry when any screen has been loading for 20 s, so no loading state is a dead end.
 */
export function AppRuntime() {
  const { user, profile } = useAuth();
  const { lang } = useLanguage();
  const pathname = usePathname() || '/';
  const router = useRouter();
  const launchHandled = useRef(false);
  const [stuck, setStuck] = useState(false);
  const retried = useRef(false);

  const userId: string | undefined = profile?.id && profile.id === user?.id ? user.id : undefined;
  const role: string | undefined = profile?.role;

  useEffect(() => {
    if (!userId) return;
    if (!launchHandled.current) {
      launchHandled.current = true;
      // coldStart is false for notifications, links, reloads and anything else that is not a plain start_url launch.
      if (brokly()?.coldStart && pathname === '/') {
        const saved = readLastRoute(userId);
        if (
          saved &&
          saved.split('?')[0] !== '/' &&
          canOpenRoute(saved.split('?')[0], role, isStandaloneApp())
        ) {
          router.replace(saved);
          return;
        }
      }
    }
    const save = () => {
      const { pathname: path, search } = window.location;
      if (canOpenRoute(path, role, isStandaloneApp())) saveLastRoute(userId, path, search);
    };
    save();
    // Filters and tabs change the address bar without a navigation: take the final state when the app is left.
    const onHide = () => document.visibilityState === 'hidden' && save();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', save);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', save);
    };
  }, [userId, role, pathname, router]);

  useEffect(() => {
    let waited = 0;
    retried.current = false;
    setStuck(false);
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (!isLoadingVisible()) {
        waited = 0;
        setStuck(false);
        return;
      }
      waited += POLL_MS;
      if (waited >= STUCK_AFTER_MS) setStuck(true);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pathname]);

  if (!stuck) return null;
  const ar = lang === 'ar';
  const retry = () => {
    // First refetch in place; if the same screen is still stuck after that, load the page again.
    if (retried.current) return window.location.reload();
    retried.current = true;
    setStuck(false);
    brokly()?.log('loading-timeout', 'retry');
    requestDataRefresh();
  };
  return (
    <div
      role="status"
      data-testid="loading-retry"
      className="fixed inset-x-3 bottom-[calc(80px+env(safe-area-inset-bottom))] z-[90] mx-auto flex max-w-md items-center gap-3 rounded-2xl border border-border bg-card px-4 py-3 shadow-lg"
    >
      <p className="flex-1 text-sm font-semibold text-foreground">
        {ar ? 'التحميل واخد وقت أطول من العادي' : 'This is taking longer than usual'}
      </p>
      <button type="button" onClick={retry} className="btn-primary min-h-[44px] shrink-0">
        {ar ? 'إعادة المحاولة' : 'Retry'}
      </button>
    </div>
  );
}
