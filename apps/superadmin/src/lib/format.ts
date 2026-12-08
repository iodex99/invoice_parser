import { formatInr } from "@invoice-parser/billing-engine";
import { paise } from "./db";

export function inr(v: bigint | number): string {
  return formatInr(typeof v === "bigint" ? paise(v) : v);
}

const IST_PARTS = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** A timestamp for display in India: "DD-MM-YYYY HH:mm" in IST (24-hour clock). */
export function ist(d: Date | null | undefined): string {
  if (!d) return "-";
  const p = Object.fromEntries(IST_PARTS.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}`;
}

/** Integer-only rendering of paise as a plain rupee string for form inputs, e.g. 99950n -> "999.50". */
export function rupeesPlain(v: bigint | null): string {
  if (v === null) return "";
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? "-" : ""}${a / 100n}.${(a % 100n).toString().padStart(2, "0")}`;
}

/** Basis points as a percent string, e.g. 1250 -> "12.50". */
export function bpPlain(bp: number | null): string {
  if (bp === null) return "";
  return `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, "0")}`;
}
