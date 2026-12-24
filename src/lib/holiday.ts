/**
 * The holiday decoration shows itself from 20 December to 7 January every year, then disappears on its own.
 * Keep the dates and the wording in step with mobile_flutter/lib/core/widgets/holiday_banner.dart.
 * Returns the season's id (the year its December falls in), or null outside the season.
 */
export function holidaySeason(now: Date): string | null {
  const month = now.getMonth() + 1;
  const day = now.getDate();
  if (month === 12 && day >= 20) return String(now.getFullYear());
  if (month === 1 && day <= 7) return String(now.getFullYear() - 1);
  return null;
}
