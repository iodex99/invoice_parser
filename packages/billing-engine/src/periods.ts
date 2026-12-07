import { addMonthsClamped, compareIstDate, daysBetween, DateError, parseIstDate, type IstDate } from "./dates.ts";

export type BillingInterval = "month" | "year";

export const BILLING_INTERVALS: readonly BillingInterval[] = ["month", "year"];

/**
 * A billing period of IST calendar days: `start` inclusive, `end` exclusive.
 * A monthly period starting 2026-01-15 is { start: "2026-01-15", end: "2026-02-15" } and has 31 days.
 */
export interface Period {
  start: IstDate;
  end: IstDate;
}

export function intervalMonths(interval: BillingInterval): number {
  switch (interval) {
    case "month":
      return 1;
    case "year":
      return 12;
  }
}

export function assertPeriod(period: Period): void {
  if (compareIstDate(period.start, period.end) >= 0) {
    throw new DateError(`period end ${period.end} must be after start ${period.start}`);
  }
}

/**
 * End (exclusive) of the period that starts at `start`. Monthly periods end on the calendar-month
 * anniversary and annual ones on the yearly anniversary, with the anchor day clamped to the end of
 * shorter months (31 -> 30/29/28; Feb 29 -> Feb 28 in non-leap years).
 *
 * `anchorDay` is the subscription's original day of month; pass it to avoid drift after a clamp
 * (e.g. anchor 31: Jan 31 -> Feb 28 -> Mar 31, not Mar 28). Defaults to the day of `start`.
 */
export function nextPeriodEnd(start: IstDate, interval: BillingInterval, anchorDay?: number): IstDate {
  return addMonthsClamped(start, intervalMonths(interval), anchorDay ?? parseIstDate(start).day);
}

/** The n-th period boundary counted from the subscription anchor date (n = 0 is the anchor itself). */
export function periodBoundary(anchor: IstDate, interval: BillingInterval, n: number): IstDate {
  return addMonthsClamped(anchor, intervalMonths(interval) * n, parseIstDate(anchor).day);
}

/** The period that starts at `start`. */
export function periodStartingAt(start: IstDate, interval: BillingInterval, anchorDay?: number): Period {
  return { start, end: nextPeriodEnd(start, interval, anchorDay) };
}

/** The period (anchored at `anchor`) that contains `date`. `date` must not precede `anchor`. */
export function periodContaining(anchor: IstDate, interval: BillingInterval, date: IstDate): Period {
  if (compareIstDate(date, anchor) < 0) throw new DateError(`${date} is before the anchor ${anchor}`);
  // Estimate the index from the month difference and correct by at most one step either way.
  const a = parseIstDate(anchor);
  const d = parseIstDate(date);
  const monthsApart = (d.year - a.year) * 12 + (d.month - a.month);
  let n = Math.max(0, Math.floor(monthsApart / intervalMonths(interval)) - 1);
  while (compareIstDate(periodBoundary(anchor, interval, n + 1), date) <= 0) n += 1;
  while (n > 0 && compareIstDate(periodBoundary(anchor, interval, n), date) > 0) n -= 1;
  return { start: periodBoundary(anchor, interval, n), end: periodBoundary(anchor, interval, n + 1) };
}

/** Total number of days in the period. */
export function periodDays(period: Period): number {
  assertPeriod(period);
  return daysBetween(period.start, period.end);
}

/**
 * Days remaining in the period when a change takes effect on `effective` (inclusive of the
 * effective day, exclusive of the end). `effective` must lie within [start, end).
 */
export function remainingDays(period: Period, effective: IstDate): number {
  assertPeriod(period);
  if (compareIstDate(effective, period.start) < 0 || compareIstDate(effective, period.end) >= 0) {
    throw new DateError(`effective date ${effective} is outside period [${period.start}, ${period.end})`);
  }
  return daysBetween(effective, period.end);
}
