'use client';
import React from 'react';
import { to12h, type CheckTimesResult } from '@/lib/attendanceTimes';

/** "07:40 AM" next to a 24h time input, so the admin sees exactly what will be saved. */
export function Time12h({ value, className = '' }: { value: string; className?: string }) {
  const label = to12h(value);
  if (!label) return null;
  return (
    <span className={`shrink-0 text-[11px] font-bold tabular-nums text-gray-500 dark:text-zinc-400 ${className}`} dir="ltr">
      {label}
    </span>
  );
}

/**
 * Inline help under the Check-out field (replaces the corner toast for validation):
 *  - red error when check-out is not after check-in,
 *  - "Did you mean 7:40 PM?" + "Yes, fix it" when the PM time is the likely intent,
 *  - "Shift ends next day" checkbox for overnight shifts,
 *  - worked time when the entry is valid.
 */
export function CheckOutAssist({
  result,
  checkOut,
  nextDay,
  onNextDay,
  onFixPm,
  allowNextDay = true,
}: {
  result: CheckTimesResult;
  checkOut: string;
  nextDay: boolean;
  onNextDay: (v: boolean) => void;
  onFixPm: (hhmm: string) => void;
  allowNextDay?: boolean;
}) {
  if (!checkOut) return null;
  const showNextDay = allowNextDay && (nextDay || (!result.ok && result.field === 'out' && result.canBeNextDay));
  return (
    <div className="mt-1.5 space-y-1.5" dir="ltr">
      {!result.ok && result.field === 'out' && (
        <p role="alert" className="text-[11px] font-semibold text-red-600 dark:text-red-400">
          {result.error}
        </p>
      )}
      {!result.ok && result.field === 'out' && result.pmSuggestion && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-900 dark:border-amber-400/40 dark:bg-amber-500/10 dark:text-amber-200">
          <span>
            Did you mean <b>{to12h(result.pmSuggestion)}</b>?
          </span>
          <button
            type="button"
            onClick={() => onFixPm(result.pmSuggestion!)}
            className="rounded-md bg-amber-500 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-amber-600"
          >
            Yes, fix it
          </button>
        </div>
      )}
      {showNextDay && (
        <label className="flex items-center gap-2 text-[11px] font-semibold text-gray-700 dark:text-zinc-200">
          <input type="checkbox" checked={nextDay} onChange={(e) => onNextDay(e.target.checked)} className="h-4 w-4 accent-current" />
          Shift ends next day
        </label>
      )}
      {result.ok && result.workedMinutes != null && (
        <p className="text-[11px] text-gray-500 dark:text-zinc-400">
          Worked {Math.floor(result.workedMinutes / 60)}h {result.workedMinutes % 60}m{nextDay ? ' · check-out on the next day' : ''}
        </p>
      )}
    </div>
  );
}
