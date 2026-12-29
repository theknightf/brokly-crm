'use client';

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { checkSession, createClient, deleteCookie, flushDataRefresh } from '@/lib/supabase/client';
import { usePathname, useRouter } from 'next/navigation';
import { ConnectionProblem } from '@/components/pwa/ConnectionProblem';
import { clearLastRoutes } from '@/lib/lastRoute';
import { normalizeAuthError } from '@/lib/authErrors';
import { setWhatsAppSenderName } from '@/lib/whatsapp';

import { deadline, profileFailure, readWorkerVersion, record, retryDelay } from '@/lib/pwa/startup';

const AuthContext = createContext<any>({});

const sleep = (ms: number) =>
  new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms));

/** Longest time the first screen may show a skeleton before the Retry screen replaces it. */
const FIRST_LOAD_TIMEOUT_MS = 12_000;

const PUBLIC_PATHS = ['/sign-up-login', '/reset-password', '/auth'];
/** The server removes the login cookies when it serves this address (see middleware.ts). */
const SIGNED_OUT_URL = '/sign-up-login?signedout=1';
const isPublicPath = (path: string) => PUBLIC_PATHS.some((p) => path.startsWith(p));

/** Remove every Supabase auth artefact from the browser (session keys and cookies) and what was saved for this user. */
function clearAuthStorage() {
  if (typeof window === 'undefined') return;
  clearLastRoutes();
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      const store = window[name];
      Object.keys(store)
        .filter((k) => k.startsWith('sb-') || k.startsWith('sb_') || k === 'brokly_session_id')
        .forEach((k) => store.removeItem(k));
    } catch {
      /* storage blocked */
    }
  }
  try {
    document.cookie
      .split(';')
      .map((c) => c.split('=')[0].trim())
      .filter((n) => n.startsWith('sb-'))
      .forEach(deleteCookie);
  } catch {
    /* ignore */
  }
}

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
};

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [user, setUser] = useState<any>(null);
  const [profile, setProfile] = useState<any>(null);
  const [session, setSession] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  /** The session or profile could not be loaded (network). Never means "signed out". */
  const [connectionProblem, setConnectionProblem] = useState(false);
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null);
  const getSupabase = () => (supabaseRef.current ??= createClient());
  const router = useRouter();
  const pathname = usePathname() || '/';
  const profileRequestRef = useRef<{ userId: string; promise: Promise<boolean> } | null>(null);
  const failure = useRef('network');
  const loadingRequest = useRef<Promise<boolean> | null>(null);
  const profileRef = useRef<any>(null);
  profileRef.current = profile;
  const retryRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; count: number }>({
    timer: null,
    count: 0,
  });
  const userRef = useRef<any>(null);
  userRef.current = user;

  // Activity tracking — automatically tracks login/session/heartbeat/logout
  // Online/session time tracking (user_sessions, user_activity_log, refresh_daily_activity) is switched off: not used, and it wrote to the database every few minutes for every open tab.

  // Sign-out that can never hang: every network step has a short timeout, and the browser state is
  // always wiped and the page hard-navigated to the login screen in `finally`.
  const hardSignOut = async (closeActivitySession = true) => {
    try {
      if (closeActivitySession) {
        const sid =
          typeof window !== 'undefined' ? localStorage.getItem('brokly_session_id') : null;
        const uid = userRef.current?.id;
        if (sid && uid) {
          await Promise.race([
            fetch(`/api/auth/session?session_id=${sid}&user_id=${uid}`, {
              method: 'DELETE',
              keepalive: true,
            }).catch(() => {}),
            sleep(1000),
          ]);
        }
      }
      await Promise.race([getSupabase().auth.signOut({ scope: 'local' }), sleep(2000)]);
    } catch (e) {
      console.error('[AuthContext] signOut failed, clearing local session anyway', e);
    } finally {
      clearAuthStorage();
      setProfile(null);
      setUser(null);
      setSession(null);
      if (typeof window !== 'undefined') window.location.replace(SIGNED_OUT_URL);
    }
  };

  /** True when the profile was read. A failed read keeps the profile already on screen: it says nothing about the user. */
  const fetchProfile = async (userId: string): Promise<boolean> => {
    // The first load and onAuthStateChange() both ask on mount; share one request per user.
    if (profileRequestRef.current?.userId === userId) return profileRequestRef.current.promise;

    const start = Date.now();
    const endpoint = '/rest/v1/user_profiles';
    const promise = Promise.resolve().then(async () => {
      try {
        const result = await deadline(
          (signal) =>
            getSupabase()
              .from('user_profiles')
              .select('*')
              .eq('id', userId)
              .abortSignal(signal)
              .single()
              .retry(false)
              .setHeader('x-brokly-startup', '1'),
          FIRST_LOAD_TIMEOUT_MS
        );
        if (userRef.current?.id !== userId || profileRequestRef.current?.promise !== promise)
          return false;
        if (!result || result.error || result.data?.id !== userId) {
          failure.current = result ? profileFailure(result.status) : 'timeout';
          record(endpoint, failure.current, start, result?.status, retryRef.current.count);
          return false;
        }
        const { data } = result;
        record(endpoint, 'ready', start, result.status, retryRef.current.count);
        // Deactivated accounts are signed out immediately so deactivation takes
        // effect on the very next profile fetch (mount, login, or session change).
        if (data.is_active === false) {
          await hardSignOut(false);
          return true;
        }
        setProfile(data);
        return true;
      } catch {
        failure.current = 'network';
        record(endpoint, 'network', start, 0, retryRef.current.count);
        return false;
      } finally {
        if (profileRequestRef.current?.promise === promise) profileRequestRef.current = null;
      }
    });

    profileRequestRef.current = { userId, promise };
    return promise;
  };

  const setSignedInUser = (next: any) => {
    // A different account must never see the previous one's role or name.
    if (userRef.current && userRef.current.id !== next?.id) {
      loadingRequest.current = null;
      profileRequestRef.current = null;
      if (retryRef.current.timer) clearTimeout(retryRef.current.timer);
      retryRef.current.timer = null;
      setProfile(null);
    }
    userRef.current = next;
    setUser(next);
  };

  /**
   * Check the session and (re)load the profile. Used on launch, on return to the app, when the network is back and by the
   * Retry button. A network failure keeps the user signed in and is retried by itself.
   */
  const loadSession = (automatic = false): Promise<boolean> => {
    if (loadingRequest.current) return loadingRequest.current;
    if (!automatic) retryRef.current.count = 0;
    const request = runSession().finally(() => {
      if (loadingRequest.current === request) loadingRequest.current = null;
    });
    loadingRequest.current = request;
    return request;
  };

  const runSession = async (): Promise<boolean> => {
    if (retryRef.current.timer) clearTimeout(retryRef.current.timer);
    retryRef.current.timer = null;

    const previous = userRef.current;
    const check = await checkSession();
    if (previous !== userRef.current && check.session?.user.id !== userRef.current?.id) {
      if (!previous && userRef.current) setTimeout(() => void loadSession(), 0);
      return false;
    }
    failure.current = 'network';
    let ok = false;
    if (check.status === 'signed-out') {
      setSession(null);
      setSignedInUser(null);
      setProfile(null);
      ok = true;
    } else if (check.status === 'ok') {
      setSession(check.session);
      if (userRef.current?.id !== check.session.user.id) setSignedInUser(check.session.user);
      ok = await fetchProfile(check.session.user.id);
      if (userRef.current?.id !== check.session.user.id) return false;
      if (ok) flushDataRefresh();
    }

    if (ok) {
      retryRef.current.count = 0;
      setConnectionProblem(false);
      setLoading(false);
    } else {
      setConnectionProblem(true);
      const wait = retryDelay(failure.current, retryRef.current.count);
      if (wait !== null) {
        retryRef.current.count += 1;
        retryRef.current.timer = setTimeout(() => void loadSession(true), wait);
      }
    }
    return ok;
  };

  useEffect(() => {
    let mounted = true;
    readWorkerVersion();
    // Never let the UI wait forever for the first session. The load itself carries on behind the Retry screen.
    const guard = setTimeout(() => {
      if (mounted && !profileRef.current) {
        record('startup', 'startup still pending', Date.now() - FIRST_LOAD_TIMEOUT_MS);
        setConnectionProblem(true);
      }
    }, FIRST_LOAD_TIMEOUT_MS);
    void loadSession().finally(() => clearTimeout(guard));

    // IMPORTANT: this callback must stay synchronous and must not await any supabase call: auth-js waits for its
    // listeners, so a query awaited here (like the profile) can deadlock with the token refresh that triggered it.
    const {
      data: { subscription },
    } = getSupabase().auth.onAuthStateChange((event, session) => {
      if (!mounted) return;
      if (!session?.user) {
        // Only SIGNED_OUT means signed out. INITIAL_SESSION is also empty when the token could not be renewed
        // because of the network; loadSession() handles that case.
        if (event !== 'SIGNED_OUT') return;
        setConnectionProblem(false);
        setSession(null);
        setSignedInUser(null);
        setProfile(null);
        setLoading(false);
        return;
      }
      setSession(session);
      // supabase-js re-announces SIGNED_IN for the SAME user whenever the tab regains focus or the token is
      // re-validated. Treating that as a new login put the whole app back on its loading skeleton.
      if (userRef.current?.id === session.user.id) {
        if (event === 'USER_UPDATED') setUser(session.user);
        return;
      }
      setSignedInUser(session.user);
      setLoading(true);
      setTimeout(() => {
        if (mounted) void loadSession();
      }, 0);
    });

    // Back in the app, or back online: renew the session if needed and re-read the profile (a name, role or
    // deactivation may have changed). Several of these events fire together, so they are throttled.
    let last = 0;
    const recheck = (event: Event) => {
      if (
        document.visibilityState !== 'visible' ||
        (event.type !== 'online' && Date.now() - last < 3000)
      )
        return;
      last = Date.now();
      void loadSession();
    };
    document.addEventListener('visibilitychange', recheck);
    window.addEventListener('pageshow', recheck);
    window.addEventListener('online', recheck);

    const retry = retryRef.current;
    return () => {
      mounted = false;
      clearTimeout(guard);
      if (retry.timer) clearTimeout(retry.timer);
      subscription.unsubscribe();
      document.removeEventListener('visibilitychange', recheck);
      window.removeEventListener('pageshow', recheck);
      window.removeEventListener('online', recheck);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The session is really gone (expired, revoked, signed out elsewhere) while a private page is open: go to the login
  // page instead of showing that page to nobody. The cookies go first, or the middleware would send us straight back.
  const signedOut = !loading && !user && !connectionProblem;
  useEffect(() => {
    if (!signedOut || isPublicPath(pathname)) return;
    clearAuthStorage();
    const key = 'brokly:login-redirect';
    let recent = false;
    try {
      recent = Date.now() - Number(sessionStorage.getItem(key) || 0) < 15_000;
      sessionStorage.setItem(key, String(Date.now()));
    } catch {
      /* storage blocked */
    }
    if (recent) {
      record('redirect', 'repeated login redirect');
      setConnectionProblem(true);
    } else window.location.replace(SIGNED_OUT_URL);
  }, [signedOut, pathname]);

  // The login page while already signed in: the server did not receive the cookie, but this phone still has the login
  // and has just written the cookie again (client.ts). Go to the app, once: if the server still says no, stay here.
  const formLoginRef = useRef(false);
  const signedInUserId = profile ? user?.id : null;
  useEffect(() => {
    if (!signedInUserId || formLoginRef.current || !pathname.startsWith('/sign-up-login')) return;
    const key = 'brokly:home-redirect';
    try {
      if (Date.now() - Number(sessionStorage.getItem(key) || 0) < 60_000) return;
      sessionStorage.setItem(key, String(Date.now()));
    } catch {
      return;
    }
    window.location.replace('/');
  }, [signedInUserId, pathname]);

  const signUp = async (email: string, password: string, metadata: Record<string, any> = {}) => {
    // Self-signup can never claim a privileged role (backed by the
    // handle_new_user trigger which also downgrades unknown/privileged roles).
    const requestedRole = String(metadata?.role || 'agent');
    const safeRole = [
      'agent',
      'broker',
      'branch_manager',
      'team_leader',
      'senior_agent',
      'telecaller',
    ].includes(requestedRole)
      ? requestedRole
      : 'agent';
    const { data, error } = await getSupabase().auth.signUp({
      email,
      password,
      options: {
        data: {
          full_name: metadata?.fullName || '',
          avatar_url: metadata?.avatarUrl || '',
          role: safeRole,
          brokerage_name: metadata?.brokerageName || '',
          phone: metadata?.phone || '',
        },
        emailRedirectTo: `${process.env.NEXT_PUBLIC_SITE_URL || window.location.origin}/auth/callback`,
      },
    });
    if (error) throw new Error(normalizeAuthError(error));
    return data;
  };

  const signIn = async (email: string, password: string) => {
    formLoginRef.current = true; // the login form opens the app itself
    try {
      const { data, error } = await getSupabase().auth.signInWithPassword({ email, password });
      if (error) {
        // Preserve the full technical detail for debugging (browser console /
        // network tab), but only surface a safe message to the user.
        console.error('[AuthContext] signInWithPassword failed', {
          status: error.status,
          code: error.code,
          message: error.message,
        });
        throw new Error(normalizeAuthError(error));
      }
      if (!data.user) throw new Error('Sign in failed. Please try again.');
      // Do not navigate until the profile (including the user's role) is ready.
      // This prevents the dashboard from rendering as an anonymous user until
      // a manual browser refresh.
      setSession(data.session);
      setSignedInUser(data.user);
      if (!(await fetchProfile(data.user.id))) void loadSession();
      // Activity session is started automatically by useActivityTracker when
      // `user` is set by onAuthStateChange. Avoid refreshing the current route
      // here; the login screen performs the navigation immediately after this
      // promise resolves.
      return data;
    } catch (err: any) {
      // Already normalized above — propagate the user-safe message as-is.
      if (
        err instanceof Error &&
        /^(Invalid email|Unable to connect|Please confirm|Too many|Password does not|Sign in failed|Authentication is not configured)/.test(
          err.message
        )
      ) {
        throw err;
      }
      throw new Error(normalizeAuthError(err));
    }
  };

  const signOut = async () => {
    await hardSignOut(true);
  };

  /**
   * Re-read the signed-in user's row from user_profiles (the single source of truth for name, role,
   * phone…) and refresh the session so the JWT / user_metadata cannot lag behind it. Call this after
   * any profile edit.
   */
  const refreshProfile = async () => {
    const uid = userRef.current?.id;
    if (!uid) return null;
    try {
      await Promise.race([getSupabase().auth.refreshSession(), sleep(4000)]);
    } catch {
      /* the profile re-read below is what matters */
    }
    await fetchProfile(uid);
    router.refresh();
    return true;
  };

  const resetPassword = async (email: string) => {
    const { error } = await getSupabase().auth.resetPasswordForEmail(email, {
      redirectTo: `${process.env.NEXT_PUBLIC_SITE_URL || window.location.origin}/auth/callback?next=/reset-password`,
    });
    if (error) throw new Error(normalizeAuthError(error));
  };

  const getCurrentUser = async () => {
    const {
      data: { user },
      error,
    } = await getSupabase().auth.getUser();
    if (error) throw error;
    return user;
  };

  const getUserProfile = async () => {
    if (!user) return null;
    const { data, error } = await getSupabase()
      .from('user_profiles')
      .select('*')
      .eq('id', user.id)
      .single();
    if (error) throw error;
    return data;
  };

  // WhatsApp buttons sign the message with the logged-in salesperson's name.
  useEffect(() => {
    setWhatsAppSenderName(profile?.full_name || user?.email?.split('@')[0] || '');
  }, [profile?.full_name, user?.email]);

  const isEmailVerified = () => user?.email_confirmed_at !== null;

  const value = {
    user,
    profile,
    session,
    loading,
    signUp,
    signIn,
    signOut,
    refreshProfile,
    resetPassword,
    getCurrentUser,
    isEmailVerified,
    getUserProfile,
  };

  // Only before anything was loaded: with a profile on screen the page stays, and the retry happens quietly behind it.
  const blocked = connectionProblem && !profile && !isPublicPath(pathname);
  return (
    <AuthContext.Provider value={value}>
      {blocked ? <ConnectionProblem onRetry={loadSession} /> : children}
    </AuthContext.Provider>
  );
};
