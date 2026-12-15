/**
 * Today / Late / Upcoming for a follow-up row — the client side of the ONE database rule
 * (public.lead_queue_bucket, exposed as `bucket` by v_open_follow_ups / follow_ups_feed).
 *
 * Rule (Africa/Cairo): no action since the lead was assigned → Today on the assignment day, Late after it;
 * otherwise the follow-up date: today → Today, passed without an action → Late, later → Upcoming.
 *
 * Always prefer the server's `bucket`. The date comparison below is only a fallback for rows that did not come
 * from the feed (offline / direct-table fallback), so every screen agrees with the database.
 */
export type QueueBucket = 'today' | 'late' | 'upcoming';

type Row = {
  status?: string | null;
  dueDate?: string | null;
  late?: boolean;
  bucket?: QueueBucket | null;
};

export function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
}

export function followUpBucket(f: Row, today: string = cairoToday()): QueueBucket | null {
  if (f.status === 'Completed' || f.status === 'Cancelled') return null;
  if (f.bucket !== undefined) return f.bucket ?? null;
  if (f.late === true) return 'late';
  const d = (f.dueDate || '').slice(0, 10);
  if (!d) return null;
  if (d < today) return f.late === false ? null : 'late';
  return d === today ? 'today' : 'upcoming';
}

const dayMs = 86400000;
const cairoDay = (iso?: string | null) =>
  iso ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(iso)) : '';

/**
 * How many days a Late row is late: days since assignment for a lead nobody acted on, otherwise days past the
 * follow-up date (at least 1). 0 when the row is not Late.
 */
export function daysLate(
  f: Row & { noAction?: boolean; assignedAt?: string | null },
  today: string = cairoToday()
): number {
  if (followUpBucket(f, today) !== 'late') return 0;
  const from = f.noAction && f.assignedAt ? cairoDay(f.assignedAt) : (f.dueDate || '').slice(0, 10);
  if (!from) return 1;
  return Math.max(1, Math.round((Date.parse(today) - Date.parse(from)) / dayMs));
}

/** Short badge text for a Late row: "No action · 3d" or "2d late". */
export function lateLabel(f: Row & { noAction?: boolean; assignedAt?: string | null }, today: string = cairoToday()): string {
  const n = daysLate(f, today);
  if (!n) return '';
  return f.noAction ? `No action · ${n}d` : `${n}d late`;
}

export const isLateRow = (f: Row, today?: string) => followUpBucket(f, today) === 'late';
export const isTodayRow = (f: Row, today?: string) => followUpBucket(f, today) === 'today';
export const isUpcomingRow = (f: Row, today?: string) => followUpBucket(f, today) === 'upcoming';
