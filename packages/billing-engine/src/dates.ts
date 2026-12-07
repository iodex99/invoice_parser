/**
 * Billing days are calendar dates in India Standard Time (Asia/Kolkata, UTC+05:30, no DST),
 * represented as ISO `YYYY-MM-DD` strings. All date arithmetic is done on "epoch days"
 * (days since 1970-01-01) so that it is independent of the host's time zone.
 */

export type IstDate = string;

export const IST_OFFSET_MINUTES = 330;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * MS_PER_MINUTE;

export class DateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DateError";
  }
}

export interface DateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (month < 1 || month > 12) throw new DateError(`invalid month ${month}`);
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function parseIstDate(date: IstDate): DateParts {
  const m = ISO_DATE.exec(date);
  if (!m) throw new DateError(`invalid IST date "${date}", expected YYYY-MM-DD`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new DateError(`invalid IST date "${date}"`);
  }
  return { year, month, day };
}

export function isIstDate(value: unknown): value is IstDate {
  if (typeof value !== "string") return false;
  try {
    parseIstDate(value);
    return true;
  } catch {
    return false;
  }
}

export function formatIstDate(parts: DateParts): IstDate {
  const { year, month, day } = parts;
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new DateError(`invalid date parts ${year}-${month}-${day}`);
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Days since 1970-01-01 for an IST calendar date. */
export function toEpochDay(date: IstDate): number {
  const { year, month, day } = parseIstDate(date);
  return Date.UTC(year, month - 1, day) / MS_PER_DAY;
}

export function fromEpochDay(epochDay: number): IstDate {
  if (!Number.isSafeInteger(epochDay)) throw new DateError(`invalid epoch day ${epochDay}`);
  const d = new Date(epochDay * MS_PER_DAY);
  return formatIstDate({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() });
}

/** The IST calendar date on which `instant` falls. */
export function toIstDate(instant: Date | number): IstDate {
  const ms = typeof instant === "number" ? instant : instant.getTime();
  if (!Number.isFinite(ms)) throw new DateError("invalid instant");
  return fromEpochDay(Math.floor((ms + IST_OFFSET_MS) / MS_PER_DAY));
}

/** The instant at which the IST date begins (00:00:00 IST), e.g. 2026-04-01 -> 2026-03-31T18:30:00Z. */
export function istDateStart(date: IstDate): Date {
  return new Date(toEpochDay(date) * MS_PER_DAY - IST_OFFSET_MS);
}

export function addDays(date: IstDate, days: number): IstDate {
  if (!Number.isSafeInteger(days)) throw new DateError(`invalid day count ${days}`);
  return fromEpochDay(toEpochDay(date) + days);
}

/** Number of days from `from` to `to` (negative if `to` is earlier). */
export function daysBetween(from: IstDate, to: IstDate): number {
  return toEpochDay(to) - toEpochDay(from);
}

export function compareIstDate(a: IstDate, b: IstDate): number {
  const d = toEpochDay(a) - toEpochDay(b);
  return d < 0 ? -1 : d > 0 ? 1 : 0;
}

/**
 * Adds `months` calendar months to `date`. The day of month is `anchorDay` (defaults to the
 * day of `date`), clamped to the last day of the target month: Jan 31 + 1 month = Feb 28/29.
 * Passing the original anchor day avoids drift: (Jan 31 -> Feb 28) + 1 month with anchor 31 = Mar 31.
 */
export function addMonthsClamped(date: IstDate, months: number, anchorDay?: number): IstDate {
  if (!Number.isSafeInteger(months)) throw new DateError(`invalid month count ${months}`);
  const { year, month, day } = parseIstDate(date);
  const anchor = anchorDay ?? day;
  if (!Number.isInteger(anchor) || anchor < 1 || anchor > 31) throw new DateError(`invalid anchor day ${anchor}`);
  const zeroBased = year * 12 + (month - 1) + months;
  const ty = Math.floor(zeroBased / 12);
  const tm = zeroBased - ty * 12 + 1;
  return formatIstDate({ year: ty, month: tm, day: Math.min(anchor, daysInMonth(ty, tm)) });
}
