import { formatInr } from "@invoice-parser/billing-engine";
import { paise } from "./db";

export function inr(v: bigint | number): string {
  return formatInr(typeof v === "bigint" ? paise(v) : v);
}

export function ist(d: Date | null | undefined): string {
  if (!d) return "-";
  return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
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
