import { brokly } from '@/lib/pwa/broklyRuntime';

/** The last page each user had open, so a cold launch from the Home Screen icon returns there. Kept on the device only. */
const PREFIX = 'brokly:lastRoute:';
/** Older than this, a launch is a new working day rather than "iOS closed my app": start at Home. */
const MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** View settings only. Search text is never stored: people search by customer name and phone number. */
const SAFE_PARAMS = ['tab', 'view', 'stage', 'status', 'scope', 'range', 'page'];

export function saveLastRoute(userId: string, pathname: string, search: string) {
  if (brokly()?.leaving) return;
  const from = new URLSearchParams(search);
  const kept = new URLSearchParams();
  for (const key of SAFE_PARAMS) {
    const value = from.get(key);
    if (value && /^[\w .,()/-]{1,60}$/.test(value) && !/\d{5,}/.test(value)) kept.set(key, value);
  }
  const qs = kept.toString();
  try {
    localStorage.setItem(
      PREFIX + userId,
      JSON.stringify({ path: qs ? `${pathname}?${qs}` : pathname, at: Date.now() })
    );
  } catch {
    /* storage unavailable: the app simply starts at Home */
  }
}

export function readLastRoute(userId: string): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFIX + userId) || 'null');
    if (!saved || typeof saved.path !== 'string' || typeof saved.at !== 'number') return null;
    const age = Date.now() - saved.at;
    if (age < 0 || age > MAX_AGE_MS || !/^\/(?!\/)/.test(saved.path)) return null;
    return saved.path;
  } catch {
    return null;
  }
}

/** On sign-out. The page is about to be left, and leaving it must not save the route again. */
export function clearLastRoutes() {
  const b = brokly();
  if (b) b.leaving = true;
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith(PREFIX))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    /* ignore */
  }
}
