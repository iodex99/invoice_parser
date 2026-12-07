import { parseIstDate, type IstDate } from "./dates.ts";
import { assertInt, MoneyError } from "./money.ts";

export interface FinancialYear {
  /** Calendar year in which the FY starts (1 April). */
  startYear: number;
  /** Short label, e.g. "2026-27". */
  label: string;
}

/** Indian financial year (1 April - 31 March) containing the IST date. */
export function financialYearOf(date: IstDate): FinancialYear {
  const { year, month } = parseIstDate(date);
  const startYear = month >= 4 ? year : year - 1;
  return { startYear, label: `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}` };
}

/**
 * Formats a GST invoice number: `<prefix>/<FY>/<seq>`, e.g. "OM/2026-27/000042".
 * GST rules allow at most 16 characters from [A-Za-z0-9/-], unique within a financial year.
 */
export function formatInvoiceNumber(prefix: string, fy: FinancialYear, sequence: number, pad = 5): string {
  assertInt(sequence, "sequence", { min: 1 });
  const n = `${prefix}/${fy.label}/${String(sequence).padStart(pad, "0")}`;
  if (!/^[A-Za-z0-9/-]+$/.test(n) || n.length > 16) {
    throw new MoneyError(`invoice number "${n}" violates GST format (max 16 chars of A-Z, 0-9, '/', '-')`);
  }
  return n;
}
