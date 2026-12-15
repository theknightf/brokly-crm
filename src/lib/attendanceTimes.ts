/**
 * One rule for every place an admin types a check-in / check-out time (edit entry, manual add, quick entry,
 * past-day override, batch). Time inputs are 24h with no AM/PM, so "07:40" typed for an evening check-out reads as
 * 07:40 AM. This helper:
 *   - rejects a check-out that is not after the check-in (same day),
 *   - suggests the PM time when that is the likely intent (07:40 → 19:40),
 *   - otherwise offers "Shift ends next day" for overnight shifts (check-out stored on the next calendar day),
 *   - builds the full timestamps that are saved (the database stores timestamptz, so the next day is just a date).
 */

export type CheckTimesInput = {
  /** Attendance day, YYYY-MM-DD (the check-in day). */
  date: string;
  /** "HH:MM" (24h). */
  checkIn: string;
  /** "HH:MM" (24h) or '' when there is no check-out yet. */
  checkOut: string;
  /** "Shift ends next day" ticked. */
  nextDay?: boolean;
};

export type CheckTimesResult =
  | {
      ok: true;
      checkInISO: string;
      checkOutISO: string | null;
      /** Minutes between check-in and check-out (null without a check-out). */
      workedMinutes: number | null;
    }
  | {
      ok: false;
      field: 'in' | 'out';
      error: string;
      /** "HH:MM" to offer as "Did you mean … PM?" */
      pmSuggestion?: string;
      /** Show the "Shift ends next day" checkbox. */
      canBeNextDay?: boolean;
    };

const TIME_RE = /^(\d{1,2}):(\d{2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function toMinutes(hhmm: string): number | null {
  const m = TIME_RE.exec(hhmm || '');
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function fromMinutes(total: number): string {
  const t = ((total % 1440) + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

/** "19:40" → "07:40 PM" ('' for an empty / invalid value). */
export function to12h(hhmm: string): string {
  const total = toMinutes(hhmm);
  if (total == null) return '';
  const h = Math.floor(total / 60);
  const m = total % 60;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

export function addDaysStr(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Full timestamp for a local wall-clock date + "HH:MM" (the admin's device clock, as before). */
export function buildLocalISO(date: string, hhmm: string, addDays = 0): string | null {
  if (!DATE_RE.test(date || '') || toMinutes(hhmm) == null) return null;
  const day = addDays ? addDaysStr(date, addDays) : date;
  const [h, m] = hhmm.split(':');
  const d = new Date(`${day}T${h.padStart(2, '0')}:${m}:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** True when a stored check-out falls on a later local calendar day than the attendance day. */
export function isNextDayCheckout(date: string, checkOutISO?: string | null): boolean {
  if (!checkOutISO || !DATE_RE.test(date || '')) return false;
  const d = new Date(checkOutISO);
  if (Number.isNaN(d.getTime())) return false;
  const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return local > date;
}

export function validateCheckTimes({ date, checkIn, checkOut, nextDay = false }: CheckTimesInput): CheckTimesResult {
  const inMin = toMinutes(checkIn);
  const inISO = buildLocalISO(date, checkIn);
  if (inMin == null || !inISO) return { ok: false, field: 'in', error: 'Enter a valid check-in time' };

  if (!checkOut) return { ok: true, checkInISO: inISO, checkOutISO: null, workedMinutes: null };

  const outMin = toMinutes(checkOut);
  if (outMin == null) return { ok: false, field: 'out', error: 'Enter a valid check-out time' };

  if (nextDay) {
    const worked = 1440 - inMin + outMin;
    if (worked > 1440) {
      return { ok: false, field: 'out', error: 'A next-day check-out must be earlier than the check-in time (shift over 24 hours)', canBeNextDay: true };
    }
    return { ok: true, checkInISO: inISO, checkOutISO: buildLocalISO(date, checkOut, 1), workedMinutes: worked };
  }

  if (outMin > inMin) {
    return { ok: true, checkInISO: inISO, checkOutISO: buildLocalISO(date, checkOut), workedMinutes: outMin - inMin };
  }

  // Check-out is not after check-in on the same day.
  const outHour = Math.floor(outMin / 60);
  if (outHour < 12 && outMin + 720 > inMin) {
    return { ok: false, field: 'out', error: 'Check-out must be after check-in', pmSuggestion: fromMinutes(outMin + 720) };
  }
  return { ok: false, field: 'out', error: 'Check-out must be after check-in', canBeNextDay: outMin < inMin };
}

/** "8h 0m" style label for worked minutes. */
export function fmtWorked(minutes: number | null): string {
  if (minutes == null) return '';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
