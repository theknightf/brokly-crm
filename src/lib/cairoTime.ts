/**
 * Day boundaries in Cairo time as ISO strings WITH an offset. A bare "2026-11-01T00:00:00" is read as UTC by the database,
 * which moved every report's day window 2-3 hours away from the Cairo day and made lists disagree with the exact counters.
 */
export function cairoBound(date: string, endOfDay: boolean): string {
  const probe = new Date(`${date}T12:00:00Z`);
  const name =
    new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', timeZoneName: 'shortOffset' })
      .formatToParts(probe)
      .find((p) => p.type === 'timeZoneName')?.value || 'GMT+2';
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name);
  const sign = m?.[1] || '+';
  const hh = (m?.[2] || '2').padStart(2, '0');
  const mm = m?.[3] || '00';
  return `${date}T${endOfDay ? '23:59:59.999' : '00:00:00'}${sign}${hh}:${mm}`;
}
