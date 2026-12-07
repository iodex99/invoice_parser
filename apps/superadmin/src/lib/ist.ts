import type { IstDate } from "@invoice-parser/billing-engine";
import { istDateStart, parseIstDate } from "@invoice-parser/billing-engine";

/** Prisma returns @db.Date columns as UTC-midnight Dates; the UTC calendar date is the IST date stored. */
export function dbDateToIst(d: Date): IstDate {
  return d.toISOString().slice(0, 10);
}

/** A @db.Date column for display in India: DD-MM-YYYY. */
export function dbDateDisplay(d: Date): string {
  return istDateDisplay(dbDateToIst(d));
}

/** An IST date (YYYY-MM-DD) for display: DD-MM-YYYY. */
export function istDateDisplay(date: IstDate): string {
  const [y, m, dd] = date.split("-");
  return `${dd}-${m}-${y}`;
}

export function istToDbDate(date: IstDate): Date {
  parseIstDate(date);
  return new Date(`${date}T00:00:00.000Z`);
}

/** RFC 3339 UTC with second precision, e.g. "2026-03-31T18:30:00Z". */
export function rfc3339(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Start of an IST day as an RFC 3339 UTC timestamp. */
export function istDateStartRfc3339(date: IstDate): string {
  return rfc3339(istDateStart(date));
}
