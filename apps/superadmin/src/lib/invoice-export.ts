/**
 * Invoices for any period, for Off Manual's accountant: one PDF per tax invoice and a GST register (CSV) of the
 * period, packed in a ZIP; or the register alone. Amounts are integer paise, written as plain rupees ("1234.50").
 */
import { GST_STATE_CODES, isIstDate, parseIstDate, type IstDate, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { strToU8, zipSync, type Zippable } from "fflate";
import { istDateDisplay } from "./ist";
import type { Option } from "./list-filters";

export type ExportPeriod = "this_month" | "last_month" | "this_quarter" | "last_quarter" | "this_fy" | "last_fy" | "all" | "custom";

export const EXPORT_PERIODS: readonly Option<ExportPeriod>[] = [
  { value: "last_month", label: "Last month" },
  { value: "this_month", label: "This month" },
  { value: "last_quarter", label: "Last quarter" },
  { value: "this_quarter", label: "This quarter" },
  { value: "last_fy", label: "Last financial year" },
  { value: "this_fy", label: "This financial year" },
  { value: "all", label: "All invoices" },
];

/** Dates typed into From or To win over the chosen period. */
export function exportPeriod(period: string | null, from: string | null, to: string | null): ExportPeriod {
  if (from || to) return "custom";
  return EXPORT_PERIODS.find((p) => p.value === period)?.value ?? "last_month";
}

export const EXPORT_FORMATS: readonly Option<"zip" | "csv">[] = [
  { value: "zip", label: "PDFs and GST register (ZIP)" },
  { value: "csv", label: "GST register only (CSV)" },
];

/** At most this many invoices in one download; a longer period is split by the admin. */
export const MAX_EXPORT_INVOICES = 5000;

export interface DateSpan {
  from: IstDate;
  to: IstDate;
}

function ymd(y: number, m: number, d: number): IstDate {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function lastDay(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function month(y: number, m: number): DateSpan {
  return { from: ymd(y, m, 1), to: ymd(y, m, lastDay(y, m)) };
}

/** A calendar quarter (Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec): also the GST return quarters of an April financial year. */
function quarter(y: number, q: number): DateSpan {
  const first = q * 3 + 1;
  return { from: ymd(y, first, 1), to: ymd(y, first + 2, lastDay(y, first + 2)) };
}

/** The financial year (1 April to 31 March) that starts in April of `startYear`. */
function financialYear(startYear: number): DateSpan {
  return { from: ymd(startYear, 4, 1), to: ymd(startYear + 1, 3, 31) };
}

/**
 * The dates a period covers, from today's IST date. "custom" takes from/to (either may be blank: from the first
 * invoice, or up to today). Returns an error string when the dates do not make a period.
 */
/** Why a download gave no file; the Invoices page words each one (see exportProblemText). */
export type ExportProblem = "dates" | "order" | "empty" | "too_many";

export function exportProblemText(code: string, from: string, to: string): string | null {
  const span = isIstDate(from) && isIstDate(to) ? ` from ${spanLabel({ from, to })}` : "";
  switch (code) {
    case "dates":
      return "Choose valid dates.";
    case "order":
      return "The start date is after the end date.";
    case "empty":
      return `No tax invoice was issued${span}.`;
    case "too_many":
      return `More than ${MAX_EXPORT_INVOICES} invoices${span}: choose a shorter period and download it in parts.`;
    default:
      return null;
  }
}

export function exportSpan(period: ExportPeriod, today: IstDate, from = "", to = ""): DateSpan | { error: ExportProblem } {
  const t = parseIstDate(today);
  const fyStart = t.month >= 4 ? t.year : t.year - 1;
  const q = Math.floor((t.month - 1) / 3);
  switch (period) {
    case "this_month":
      return month(t.year, t.month);
    case "last_month":
      return t.month === 1 ? month(t.year - 1, 12) : month(t.year, t.month - 1);
    case "this_quarter":
      return quarter(t.year, q);
    case "last_quarter":
      return q === 0 ? quarter(t.year - 1, 3) : quarter(t.year, q - 1);
    case "this_fy":
      return financialYear(fyStart);
    case "last_fy":
      return financialYear(fyStart - 1);
    case "all":
      return { from: "2000-01-01", to: today };
    case "custom": {
      if ((from && !isIstDate(from)) || (to && !isIstDate(to))) return { error: "dates" };
      const f = from || "2000-01-01";
      const e = to || today;
      if (f > e) return { error: "order" };
      return { from: f, to: e };
    }
  }
}

/** "01-04-2026 to 31-03-2027", for headings and file names. */
export function spanLabel(s: DateSpan): string {
  return `${istDateDisplay(s.from)} to ${istDateDisplay(s.to)}`;
}

// ---- the GST register ---------------------------------------------------------------------------

export interface RegisterInvoice {
  number: string;
  fy: string;
  issueDate: IstDate;
  customerName: string;
  customerGstin: string | null;
  customerStateCode: string;
  supplierStateCode: string;
  breakdown: InvoiceBreakdown;
  taxablePaise: bigint;
  cgstPaise: bigint;
  sgstPaise: bigint;
  igstPaise: bigint;
  totalPaise: bigint;
  razorpayPaymentId: string | null;
  /** IST date the payment was captured, when known. */
  paidOn: IstDate | null;
}

/** Plain rupees with two decimals and no grouping, for spreadsheets: 123450n -> "1234.50". */
export function plainRupees(paise: bigint): string {
  const neg = paise < 0n;
  const a = neg ? -paise : paise;
  return `${neg ? "-" : ""}${a / 100n}.${(a % 100n).toString().padStart(2, "0")}`;
}

function rate(bp: number): string {
  return `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, "0")}`;
}

/**
 * One CSV cell. Text that a spreadsheet would run as a formula (=, +, -, @, tab or CR first) is prefixed with an
 * apostrophe; numbers are written by this module and never are.
 */
function cell(v: string, text = true): string {
  const safe = text && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const REGISTER_HEADER = [
  "Invoice number",
  "Invoice date",
  "Financial year",
  "Customer name",
  "Customer GSTIN",
  "Invoice type",
  "Place of supply",
  "Supply type",
  "Reverse charge",
  "SAC",
  "GST rate (%)",
  "Taxable value",
  "CGST",
  "SGST",
  "IGST",
  "Total tax",
  "Invoice total",
  "Razorpay payment ID",
  "Paid on",
];

/** The register: one row per invoice, oldest first as given. A UTF-8 BOM so Excel reads names correctly. */
export function registerCsv(rows: readonly RegisterInvoice[]): string {
  const lines = [REGISTER_HEADER.map((h) => cell(h)).join(",")];
  for (const r of rows) {
    const sacs = [...new Set(r.breakdown.lines.map((l) => l.sac))].join(" ");
    lines.push(
      [
        cell(r.number),
        cell(istDateDisplay(r.issueDate)),
        cell(r.fy),
        cell(r.customerName),
        cell(r.customerGstin ?? ""),
        cell(r.customerGstin ? "B2B" : "B2C"),
        cell(`${r.customerStateCode}-${GST_STATE_CODES[r.customerStateCode] ?? "Unknown"}`),
        cell(r.breakdown.supplyType === "intra_state" ? "Intra-state" : "Inter-state"),
        cell("N"),
        cell(sacs),
        cell(rate(r.breakdown.rateBasisPoints), false),
        cell(plainRupees(r.taxablePaise), false),
        cell(plainRupees(r.cgstPaise), false),
        cell(plainRupees(r.sgstPaise), false),
        cell(plainRupees(r.igstPaise), false),
        cell(plainRupees(r.cgstPaise + r.sgstPaise + r.igstPaise), false),
        cell(plainRupees(r.totalPaise), false),
        cell(r.razorpayPaymentId ?? ""),
        cell(r.paidOn ? istDateDisplay(r.paidOn) : ""),
      ].join(","),
    );
  }
  return `\ufeff${lines.join("\r\n")}\r\n`;
}

/** Period totals: all invoices, then B2B (customer has a GSTIN) and B2C, then intra- and inter-state. */
export function summaryCsv(span: DateSpan, rows: readonly RegisterInvoice[]): string {
  const sum = (sel: (r: RegisterInvoice) => boolean) => {
    const g = rows.filter(sel);
    const t = (k: (r: RegisterInvoice) => bigint) => g.reduce((s, r) => s + k(r), 0n);
    return [
      String(g.length),
      plainRupees(t((r) => r.taxablePaise)),
      plainRupees(t((r) => r.cgstPaise)),
      plainRupees(t((r) => r.sgstPaise)),
      plainRupees(t((r) => r.igstPaise)),
      plainRupees(t((r) => r.totalPaise)),
    ].join(",");
  };
  const lines = [
    `Period,${cell(spanLabel(span))}`,
    "",
    "Group,Invoices,Taxable value,CGST,SGST,IGST,Invoice total",
    `All invoices,${sum(() => true)}`,
    `B2B (customer GSTIN),${sum((r) => r.customerGstin !== null)}`,
    `B2C (unregistered),${sum((r) => r.customerGstin === null)}`,
    `Intra-state,${sum((r) => r.breakdown.supplyType === "intra_state")}`,
    `Inter-state,${sum((r) => r.breakdown.supplyType !== "intra_state")}`,
  ];
  if (rows.length > 0) lines.push("", `First invoice,${cell(rows[0]!.number)}`, `Last invoice,${cell(rows[rows.length - 1]!.number)}`);
  return `\ufeff${lines.join("\r\n")}\r\n`;
}

/** A name for the downloaded files, e.g. "Off-Manual-invoices-01-04-2026-to-31-03-2027". */
export function exportBaseName(span: DateSpan): string {
  return `Off-Manual-invoices-${istDateDisplay(span.from)}-to-${istDateDisplay(span.to)}`;
}

/** The ZIP: the register, the summary and every PDF under pdf/. Fixed timestamps keep it reproducible. */
export function exportZip(span: DateSpan, rows: readonly RegisterInvoice[], pdfs: readonly { name: string; bytes: Uint8Array }[]): Uint8Array {
  const base = exportBaseName(span);
  const mtime = new Date(Date.UTC(2000, 0, 1));
  const files: Zippable = {
    [`${base}/GST-register.csv`]: [strToU8(registerCsv(rows)), { mtime }],
    [`${base}/Summary.csv`]: [strToU8(summaryCsv(span, rows)), { mtime }],
  };
  // PDFs are already compressed: stored, not deflated again.
  for (const p of pdfs) files[`${base}/pdf/${p.name}`] = [p.bytes, { level: 0, mtime }];
  return zipSync(files, { level: 6 });
}
