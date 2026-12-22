import {
  canUseItConsole,
  canViewTeams,
  isAdminRole,
  isItRole,
  isOfficeGirlRole,
} from '@/lib/roles';
import { isPlainSalesAgent, isPwaAgentAllowedPath } from '@/hooks/usePwaAgentRestriction';

/** Pages that can be reopened after a cold launch. Sign-in, reset-password and one-off pages are deliberately missing. */
const PAGES = [
  '/admin',
  '/attendance',
  '/calculator',
  '/calendar',
  '/call-logs',
  '/customers',
  '/deals',
  '/duplicate-leads',
  '/duplicates',
  '/expenses',
  '/follow-ups',
  '/import-history',
  '/it',
  '/leads',
  '/leads-management',
  '/locations',
  '/projects',
  '/pwa-dashboard',
  '/reports',
  '/reservations',
  '/settings',
  '/teams',
  '/units',
  '/workspace',
];

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`);

/** The same rules the sidebar and AppLayout apply. It only shapes the UI; the database still enforces data access. */
export function canOpenRoute(
  path: string,
  role: string | null | undefined,
  standalone: boolean
): boolean {
  if (!role) return false;
  if (path === '/') return true;
  if (!PAGES.some((p) => under(path, p))) return false;
  if (isItRole(role)) return under(path, '/it') || under(path, '/settings');
  if (isOfficeGirlRole(role)) return under(path, '/attendance') || under(path, '/settings');
  if (under(path, '/it') && !canUseItConsole(role)) return false;
  if (['/admin', '/expenses', '/duplicate-leads'].some((p) => under(path, p)) && !isAdminRole(role))
    return false;
  if (['/teams', '/import-history'].some((p) => under(path, p)) && !canViewTeams(role))
    return false;
  if (standalone && isPlainSalesAgent(role) && !isPwaAgentAllowedPath(path)) return false;
  return true;
}
