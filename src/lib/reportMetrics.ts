// A business day is a calendar day in Cairo, including the 23/25-hour DST days.
const calendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
export function cairoDay(value: Date | number | string = Date.now()) {
  const parts = calendar.formatToParts(new Date(value));
  return ['year', 'month', 'day'].map((k) => parts.find((p) => p.type === k)!.value).join('-');
}

export function moveDay(day: string, days: number) {
  return new Date(Date.parse(day + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
}

export function validDay(day: string) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) && moveDay(day, 0) === day
  );
}

// Find the first real instant on the requested day, even if Cairo skips midnight.
export function cairoStart(day: string) {
  if (!validDay(day)) throw new RangeError('Invalid report date');
  let hi = Date.parse(day + 'T00:00:00Z');
  let lo = hi - 5 * 3600000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (cairoDay(mid) < day) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function nextCairoDay() {
  return cairoStart(moveDay(cairoDay(), 1));
}

export function reportRange(from: string | null, to: string | null) {
  if (!from && !to) return { start: -Infinity, end: Infinity, previous: -Infinity };
  if (!from || !to || !validDay(from) || !validDay(to) || from > to)
    throw new RangeError('Invalid date range');
  const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  return {
    start: cairoStart(from),
    end: cairoStart(moveDay(to, 1)),
    previous: cairoStart(moveDay(from, -days)),
  };
}

export function periodQuery<T extends { gte: Function; lt: Function }>(
  query: T,
  range: ReturnType<typeof reportRange>
): T {
  return Number.isFinite(range.start)
    ? query
        .gte('created_at', new Date(range.start).toISOString())
        .lt('created_at', new Date(range.end).toISOString())
    : query;
}

export const isDeal = (row: { crm_status?: string | null; lead_status?: string | null }) =>
  /^(done deal|won|d\.deal)$/i.test((row.crm_status || row.lead_status || '').trim());

export const dealValue = (row: { final_price?: unknown; total_price?: unknown }) =>
  Number(row.final_price) || Number(row.total_price) || 0;

export const ownerOf = (row: { assigned_to?: string | null; created_by?: string | null }) =>
  row.assigned_to || row.created_by || null;

export function activityMatches(
  row: { lead_id?: string | null; entity_id?: string | null; entity_type?: string | null },
  ids: Set<string> | null
) {
  if (!ids) return true;
  const id = row.lead_id || (row.entity_type === 'lead' ? row.entity_id : null);
  return !!id && ids.has(id);
}

export function workingDayCount(from: string, to: string) {
  let n = 0;
  for (let d = from; d && d <= to; d = moveDay(d, 1)) if (new Date(d).getUTCDay() !== 5) n++;
  return n;
}
