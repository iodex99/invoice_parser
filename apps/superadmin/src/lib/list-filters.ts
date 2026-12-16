/**
 * Filters and sort orders for the admin lists. Each list reads its filters from the page's query string (plain GET
 * forms, so a filtered list can be bookmarked or shared with another operator) and turns them into a Prisma
 * `where` and `orderBy`. Only the values listed here are accepted: anything else falls back to the default, so a
 * hand-edited URL can never reach an unexpected column.
 */
import type { Prisma } from "@prisma/client";
import { addDays, istDateStart, isIstDate, sumPaise, toIstDate, type InvoiceLine, type IstDate, type Paise } from "@invoice-parser/billing-engine";
import type { AttentionItem } from "@/lib/attention";
import { istToDbDate } from "@/lib/ist";

/** What Next.js passes as `searchParams`. */
export type Params = Record<string, string | string[] | undefined>;

export type Option<T extends string> = { value: T; label: string };

const TEXT_MAX = 100;

/** The first value of a query parameter, trimmed. */
export function param(sp: Params, key: string): string {
  const v = sp[key];
  return (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();
}

/** Free text from the query string, at most 100 characters. */
export function textParam(sp: Params, key: string): string {
  return param(sp, key).slice(0, TEXT_MAX);
}

/** One of the allowed values, else the fallback (the first allowed value when none is given). */
export function pick<T extends string>(sp: Params, key: string, allowed: readonly T[], fallback: T = allowed[0]!): T {
  const v = param(sp, key);
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** A date from an `<input type="date">` (YYYY-MM-DD), or "" when it is missing or not a real date. */
export function dateParam(sp: Params, key: string): IstDate | "" {
  const v = param(sp, key);
  return isIstDate(v) ? v : "";
}

/** Values of an `<option>` list. */
export function values<T extends string>(options: readonly Option<T>[]): T[] {
  return options.map((o) => o.value);
}

/** Every word typed appears in the field (case-insensitive): one `AND` of `OR`s across the given fields. */
function words(q: string): string[] {
  return q.split(/\s+/).filter(Boolean).slice(0, 8);
}

/** Instant range for IST calendar days: from the start of `from` up to (not including) the day after `to`. */
export function istDayRange(from: IstDate | "", to: IstDate | ""): { gte?: Date; lt?: Date } | undefined {
  if (!from && !to) return undefined;
  const r: { gte?: Date; lt?: Date } = {};
  if (from) r.gte = istDateStart(from);
  if (to) r.lt = istDateStart(addDays(to, 1));
  return r;
}

/** Range on a @db.Date column (stored as UTC midnight of the IST date). */
export function dbDateRange(from: IstDate | "", to: IstDate | ""): { gte?: Date; lte?: Date } | undefined {
  if (!from && !to) return undefined;
  const r: { gte?: Date; lte?: Date } = {};
  if (from) r.gte = istToDbDate(from);
  if (to) r.lte = istToDbDate(to);
  return r;
}

/** The list's address keeping only the given parameters: "Clear filters" on a page with two filter forms. */
export function hrefKeeping(path: string, sp: Params, keys: readonly string[]): string {
  const u = new URLSearchParams();
  for (const k of keys) {
    const v = param(sp, k);
    if (v) u.set(k, v);
  }
  const qs = u.toString();
  return qs ? `${path}?${qs}` : path;
}

// ------------------------------------------------------------------------------------------------ firms

export const FIRM_STATUSES = [
  { value: "", label: "Any status" },
  { value: "active", label: "Active" },
  { value: "suspended", label: "Suspended" },
  { value: "closed", label: "Closed" },
] as const satisfies readonly Option<string>[];

export const FIRM_RENEWALS = [
  { value: "", label: "Any" },
  { value: "overdue", label: "Paid-until date has passed" },
  { value: "soon", label: "Renews in the next 30 days" },
  { value: "later", label: "Paid for more than 30 days" },
  { value: "no_end", label: "No end date" },
  { value: "pending", label: "Waiting for first payment" },
  { value: "none", label: "No subscription" },
] as const satisfies readonly Option<string>[];

export const FIRM_SORTS = [
  { value: "name", label: "Name, A to Z" },
  { value: "name_desc", label: "Name, Z to A" },
  { value: "paid_until", label: "Paid until, soonest first" },
  { value: "paid_until_desc", label: "Paid until, latest first" },
  { value: "seats", label: "Most seats first" },
  { value: "newest", label: "Newest firm first" },
  { value: "oldest", label: "Oldest firm first" },
] as const satisfies readonly Option<string>[];

export type FirmFilter = {
  q: string;
  status: (typeof FIRM_STATUSES)[number]["value"];
  plan: string;
  state: string;
  renewal: (typeof FIRM_RENEWALS)[number]["value"];
  sort: (typeof FIRM_SORTS)[number]["value"];
};

export const RENEWAL_SOON_DAYS = 30;

/** `plan` is a plan id from the page's own list, or "none"; `state` is a two-digit GST state code. */
export function parseFirmFilter(sp: Params, planIds: readonly string[]): FirmFilter {
  const plan = param(sp, "plan");
  const state = param(sp, "state");
  return {
    q: textParam(sp, "q"),
    status: pick(sp, "status", values(FIRM_STATUSES)),
    plan: plan === "none" || planIds.includes(plan) ? plan : "",
    state: /^\d{2}$/.test(state) ? state : "",
    renewal: pick(sp, "renewal", values(FIRM_RENEWALS)),
    sort: pick(sp, "sort", values(FIRM_SORTS)),
  };
}

export function isFirmFiltered(f: FirmFilter): boolean {
  return Boolean(f.q || f.status || f.plan || f.state || f.renewal);
}

/** `today` is the IST date the page is shown on. Paid until is exclusive: a firm whose end is today has lapsed. */
export function firmWhere(f: FirmFilter, today: IstDate): Prisma.FirmWhereInput {
  const and: Prisma.FirmWhereInput[] = [];
  for (const w of words(f.q)) {
    and.push({
      OR: [
        { name: { contains: w, mode: "insensitive" } },
        { contactEmail: { contains: w, mode: "insensitive" } },
        { contactPhone: { contains: w, mode: "insensitive" } },
        { gstin: { contains: w, mode: "insensitive" } },
      ],
    });
  }
  if (f.status) and.push({ status: f.status });
  if (f.state) and.push({ stateCode: f.state });
  if (f.plan === "none") and.push({ subscription: { is: null } });
  else if (f.plan) and.push({ subscription: { is: { planId: f.plan } } });
  // A subscription waiting for its first payment has no paid term yet, so the date filters leave it out.
  const end = (r: Prisma.DateTimeNullableFilter): Prisma.FirmWhereInput => ({ subscription: { is: { currentPeriodEnd: r, status: { not: "pending" } } } });
  const todayDb = istToDbDate(today);
  const soonDb = istToDbDate(addDays(today, RENEWAL_SOON_DAYS));
  if (f.renewal === "overdue") and.push(end({ lte: todayDb }));
  else if (f.renewal === "soon") and.push(end({ gt: todayDb, lte: soonDb }));
  else if (f.renewal === "later") and.push(end({ gt: soonDb }));
  else if (f.renewal === "no_end") and.push({ subscription: { is: { currentPeriodEnd: null, status: { not: "pending" } } } });
  else if (f.renewal === "pending") and.push({ subscription: { is: { status: "pending" } } });
  else if (f.renewal === "none") and.push({ subscription: { is: null } });
  return and.length ? { AND: and } : {};
}

export function firmOrderBy(f: FirmFilter): Prisma.FirmOrderByWithRelationInput[] {
  const byName: Prisma.FirmOrderByWithRelationInput = { name: "asc" };
  switch (f.sort) {
    case "name":
      return [byName, { id: "asc" }];
    case "name_desc":
      return [{ name: "desc" }, { id: "asc" }];
    case "paid_until":
      return [{ subscription: { currentPeriodEnd: { sort: "asc", nulls: "last" } } }, byName];
    case "paid_until_desc":
      return [{ subscription: { currentPeriodEnd: { sort: "desc", nulls: "last" } } }, byName];
    case "seats":
      return [{ subscription: { seats: "desc" } }, byName];
    case "newest":
      return [{ createdAt: "desc" }, byName];
    case "oldest":
      return [{ createdAt: "asc" }, byName];
  }
}

// ------------------------------------------------------------------------------------------------ invoices

export const INVOICE_TAXES = [
  { value: "", label: "Any tax" },
  { value: "intra", label: "CGST + SGST (same state)" },
  { value: "inter", label: "IGST (other state)" },
] as const satisfies readonly Option<string>[];

export const INVOICE_SORTS = [
  { value: "number_desc", label: "Number, latest first" },
  { value: "number", label: "Number, earliest first" },
  { value: "total_desc", label: "Largest total first" },
  { value: "total", label: "Smallest total first" },
  { value: "customer", label: "Customer, A to Z" },
] as const satisfies readonly Option<string>[];

export type InvoiceFilter = {
  q: string;
  fy: string;
  from: IstDate | "";
  to: IstDate | "";
  tax: (typeof INVOICE_TAXES)[number]["value"];
  sort: (typeof INVOICE_SORTS)[number]["value"];
};

export const INVOICE_PARAMS = ["q", "fy", "from", "to", "tax", "sort"] as const;

/** `prefix` names the parameters apart when the list shares a page with others (the firm page uses "i"). */
export function parseInvoiceFilter(sp: Params, prefix = ""): InvoiceFilter {
  const fy = param(sp, `${prefix}fy`);
  return {
    q: textParam(sp, `${prefix}q`),
    fy: /^\d{4}-\d{2}$/.test(fy) ? fy : "",
    from: dateParam(sp, `${prefix}from`),
    to: dateParam(sp, `${prefix}to`),
    tax: pick(sp, `${prefix}tax`, values(INVOICE_TAXES)),
    sort: pick(sp, `${prefix}sort`, values(INVOICE_SORTS)),
  };
}

export function isInvoiceFiltered(f: InvoiceFilter): boolean {
  return Boolean(f.q || f.fy || f.from || f.to || f.tax);
}

export function invoiceWhere(f: InvoiceFilter): Prisma.InvoiceWhereInput {
  const and: Prisma.InvoiceWhereInput[] = [];
  for (const w of words(f.q)) {
    and.push({
      OR: [
        { number: { contains: w, mode: "insensitive" } },
        { customerName: { contains: w, mode: "insensitive" } },
        { customerGstin: { contains: w, mode: "insensitive" } },
      ],
    });
  }
  if (f.fy) and.push({ fy: f.fy });
  const range = dbDateRange(f.from, f.to);
  if (range) and.push({ issueDate: range });
  if (f.tax === "inter") and.push({ igstPaise: { gt: 0 } });
  else if (f.tax === "intra") and.push({ igstPaise: 0 });
  return and.length ? { AND: and } : {};
}

export function invoiceOrderBy(f: InvoiceFilter): Prisma.InvoiceOrderByWithRelationInput[] {
  const latest: Prisma.InvoiceOrderByWithRelationInput[] = [{ fy: "desc" }, { sequence: "desc" }];
  switch (f.sort) {
    case "number_desc":
      return latest;
    case "number":
      return [{ fy: "asc" }, { sequence: "asc" }];
    case "total_desc":
      return [{ totalPaise: "desc" }, ...latest];
    case "total":
      return [{ totalPaise: "asc" }, ...latest];
    case "customer":
      return [{ customerName: "asc" }, ...latest];
  }
}

// ------------------------------------------------------------------------------------------------ payments

export const PAYMENT_STATUSES = [
  { value: "", label: "Any status" },
  { value: "created", label: "Awaiting payment" },
  { value: "authorized", label: "Authorized" },
  { value: "captured", label: "Captured" },
  { value: "failed", label: "Failed" },
] as const satisfies readonly Option<string>[];

export const PAYMENT_PURPOSES = [
  { value: "", label: "Any purpose" },
  { value: "renewal", label: "Renewal" },
  { value: "seat_increase", label: "Seat increase" },
  { value: "plan_change", label: "Plan change" },
  { value: "purchase", label: "First payment" },
  { value: "updates_renewal", label: "Updates renewal" },
  { value: "setup_fee", label: "Setup fee" },
] as const satisfies readonly Option<string>[];

export const PAYMENT_INVOICED = [
  { value: "", label: "Any" },
  { value: "yes", label: "Invoice issued" },
  { value: "no", label: "No invoice yet" },
] as const satisfies readonly Option<string>[];

export const PAYMENT_SORTS = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "amount_desc", label: "Largest amount first" },
  { value: "amount", label: "Smallest amount first" },
  { value: "firm", label: "Firm, A to Z" },
] as const satisfies readonly Option<string>[];

export type PaymentFilter = {
  q: string;
  status: (typeof PAYMENT_STATUSES)[number]["value"];
  purpose: (typeof PAYMENT_PURPOSES)[number]["value"];
  invoiced: (typeof PAYMENT_INVOICED)[number]["value"];
  from: IstDate | "";
  to: IstDate | "";
  sort: (typeof PAYMENT_SORTS)[number]["value"];
};

export const PAYMENT_PARAMS = ["q", "status", "purpose", "invoiced", "from", "to", "sort"] as const;

/** `prefix` names the parameters apart when the list shares a page with others (the firm page uses "p"). */
export function parsePaymentFilter(sp: Params, prefix = ""): PaymentFilter {
  return {
    q: textParam(sp, `${prefix}q`),
    status: pick(sp, `${prefix}status`, values(PAYMENT_STATUSES)),
    purpose: pick(sp, `${prefix}purpose`, values(PAYMENT_PURPOSES)),
    invoiced: pick(sp, `${prefix}invoiced`, values(PAYMENT_INVOICED)),
    from: dateParam(sp, `${prefix}from`),
    to: dateParam(sp, `${prefix}to`),
    sort: pick(sp, `${prefix}sort`, values(PAYMENT_SORTS)),
  };
}

export function isPaymentFiltered(f: PaymentFilter): boolean {
  return Boolean(f.q || f.status || f.purpose || f.invoiced || f.from || f.to);
}

export function paymentWhere(f: PaymentFilter): Prisma.PaymentWhereInput {
  const and: Prisma.PaymentWhereInput[] = [];
  for (const w of words(f.q)) {
    and.push({
      OR: [
        { firm: { name: { contains: w, mode: "insensitive" } } },
        { razorpayOrderId: { contains: w, mode: "insensitive" } },
        { razorpayPaymentId: { contains: w, mode: "insensitive" } },
        { failureCode: { contains: w, mode: "insensitive" } },
        { invoice: { is: { number: { contains: w, mode: "insensitive" } } } },
      ],
    });
  }
  if (f.status) and.push({ status: f.status });
  if (f.purpose) and.push({ purpose: f.purpose });
  if (f.invoiced === "yes") and.push({ invoice: { isNot: null } });
  else if (f.invoiced === "no") and.push({ invoice: { is: null } });
  const range = istDayRange(f.from, f.to);
  if (range) and.push({ createdAt: range });
  return and.length ? { AND: and } : {};
}

export function paymentOrderBy(f: PaymentFilter): Prisma.PaymentOrderByWithRelationInput[] {
  const newest: Prisma.PaymentOrderByWithRelationInput = { createdAt: "desc" };
  switch (f.sort) {
    case "newest":
      return [newest, { id: "asc" }];
    case "oldest":
      return [{ createdAt: "asc" }, { id: "asc" }];
    case "amount_desc":
      return [{ amountPaise: "desc" }, newest];
    case "amount":
      return [{ amountPaise: "asc" }, newest];
    case "firm":
      return [{ firm: { name: "asc" } }, newest];
  }
}

// ------------------------------------------------------------------------------------------------ pay page: the firm's payments
// Public page reached by a bearer link, so the history shows only date, purpose, amount, status and invoice number,
// and its search matches invoice numbers only: never Razorpay ids, failure codes or other firms. Parameters start
// with "h".

export const HISTORY_PARAMS = prefixed("h", ["q", "status", "purpose", "sort"]);

export const HISTORY_SORTS = PAYMENT_SORTS.filter((o) => o.value !== "firm");

export function parseHistoryFilter(sp: Params): PaymentFilter {
  const f = parsePaymentFilter(sp, "h");
  return { ...f, invoiced: "", from: "", to: "", sort: f.sort === "firm" ? "newest" : f.sort };
}

export function historyWhere(firmId: string, f: PaymentFilter): Prisma.PaymentWhereInput {
  const and: Prisma.PaymentWhereInput[] = [{ firmId }];
  for (const w of words(f.q)) and.push({ invoice: { is: { number: { contains: w, mode: "insensitive" } } } });
  if (f.status) and.push({ status: f.status });
  if (f.purpose) and.push({ purpose: f.purpose });
  return { AND: and };
}

// ------------------------------------------------------------------------------------------------ pay page: receipts
// The firm's tax invoices on the checkout page, which is reached by a bearer link: number, date, purpose and
// amounts only (no addresses, GSTINs or Razorpay ids), and the search matches invoice numbers only. Parameters
// start with "r".

export const RECEIPT_PARAMS = prefixed("r", ["q", "purpose", "from", "to", "sort"]);

export const RECEIPT_SORTS = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "total_desc", label: "Largest total first" },
  { value: "total", label: "Smallest total first" },
] as const satisfies readonly Option<string>[];

export type ReceiptFilter = {
  q: string;
  purpose: (typeof PAYMENT_PURPOSES)[number]["value"];
  from: IstDate | "";
  to: IstDate | "";
  sort: (typeof RECEIPT_SORTS)[number]["value"];
};

export function parseReceiptFilter(sp: Params): ReceiptFilter {
  return {
    q: textParam(sp, "rq"),
    purpose: pick(sp, "rpurpose", values(PAYMENT_PURPOSES)),
    from: dateParam(sp, "rfrom"),
    to: dateParam(sp, "rto"),
    sort: pick(sp, "rsort", values(RECEIPT_SORTS)),
  };
}

export function isReceiptFiltered(f: ReceiptFilter): boolean {
  return Boolean(f.q || f.purpose || f.from || f.to);
}

/** Always limited to the one firm the pay link belongs to. */
export function receiptWhere(firmId: string, f: ReceiptFilter): Prisma.InvoiceWhereInput {
  const and: Prisma.InvoiceWhereInput[] = [{ firmId }];
  for (const w of words(f.q)) and.push({ number: { contains: w, mode: "insensitive" } });
  if (f.purpose) and.push({ payment: { is: { purpose: f.purpose } } });
  const range = dbDateRange(f.from, f.to);
  if (range) and.push({ issueDate: range });
  return { AND: and };
}

export function receiptOrderBy(f: ReceiptFilter): Prisma.InvoiceOrderByWithRelationInput[] {
  const newest: Prisma.InvoiceOrderByWithRelationInput[] = [{ fy: "desc" }, { sequence: "desc" }];
  switch (f.sort) {
    case "newest":
      return newest;
    case "oldest":
      return [{ fy: "asc" }, { sequence: "asc" }];
    case "total_desc":
      return [{ totalPaise: "desc" }, ...newest];
    case "total":
      return [{ totalPaise: "asc" }, ...newest];
  }
}

// ------------------------------------------------------------------------------------------------ pay page: receipt lines
// The lines of the firm's tax invoices on the checkout page, one list across the receipts. Lines come from each
// invoice's stored breakdown; an invoice without one contributes no lines (nothing is made up). The search matches
// line descriptions only. Parameters start with "rl".

export const RECEIPT_LINE_PARAMS = prefixed("rl", ["q", "inv", "kind", "sort"]);

export const RECEIPT_LINE_SORTS = [
  { value: "newest", label: "Newest invoice first" },
  { value: "oldest", label: "Oldest invoice first" },
  { value: "total_desc", label: "Largest total first" },
  { value: "total", label: "Smallest total first" },
  { value: "description", label: "Description, A to Z" },
] as const satisfies readonly Option<string>[];

export type ReceiptLineFilter = {
  q: string;
  /** One invoice number, or "" for all. */
  inv: string;
  kind: (typeof LINE_KINDS)[number]["value"];
  sort: (typeof RECEIPT_LINE_SORTS)[number]["value"];
};

/** `numbers` are the invoice numbers whose lines are listed. */
export function parseReceiptLineFilter(sp: Params, numbers: readonly string[]): ReceiptLineFilter {
  const inv = param(sp, "rlinv");
  return {
    q: textParam(sp, "rlq"),
    inv: numbers.includes(inv) ? inv : "",
    kind: pick(sp, "rlkind", values(LINE_KINDS)),
    sort: pick(sp, "rlsort", values(RECEIPT_LINE_SORTS)),
  };
}

export function isReceiptLineFiltered(f: ReceiptLineFilter): boolean {
  return Boolean(f.q || f.inv || f.kind);
}

export type ReceiptLine = { number: string; issueDate: Date; paymentId: string | null; n: number; line: InvoiceLine };

/** Every line of the given invoices (newest invoice first), each with its line number on its invoice (from 1). */
export function receiptLines(
  invoices: readonly { number: string; issueDate: Date; paymentId: string | null; breakdown: unknown }[],
): ReceiptLine[] {
  return invoices.flatMap((inv) => {
    const lines = (inv.breakdown as { lines?: unknown } | null)?.lines;
    if (!Array.isArray(lines)) return [];
    return (lines as InvoiceLine[]).map((line, i) => ({ number: inv.number, issueDate: inv.issueDate, paymentId: inv.paymentId, n: i + 1, line }));
  });
}

/** `rows` as receiptLines returns them; ties keep that order. */
export function filterReceiptLines(rows: readonly ReceiptLine[], f: ReceiptLineFilter): ReceiptLine[] {
  const ws = words(f.q.toLowerCase());
  const out = rows
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => {
      if (f.inv && r.number !== f.inv) return false;
      if (f.kind === "charge" && r.line.taxablePaise < 0) return false;
      if (f.kind === "credit" && r.line.taxablePaise >= 0) return false;
      const hay = r.line.description.toLowerCase();
      return ws.every((w) => hay.includes(w));
    });
  if (f.sort === "oldest") {
    // Invoices oldest first, each invoice's lines still in their own order.
    const invoiceOrder = [...new Set(rows.map((r) => r.number))].reverse();
    out.sort((a, b) => invoiceOrder.indexOf(a.r.number) - invoiceOrder.indexOf(b.r.number) || a.r.n - b.r.n);
  } else if (f.sort === "total_desc") out.sort((a, b) => b.r.line.totalPaise - a.r.line.totalPaise || a.i - b.i);
  else if (f.sort === "total") out.sort((a, b) => a.r.line.totalPaise - b.r.line.totalPaise || a.i - b.i);
  else if (f.sort === "description") out.sort((a, b) => a.r.line.description.localeCompare(b.r.line.description) || a.i - b.i);
  return out.map(({ r }) => r);
}

// ------------------------------------------------------------------------------------------------ pay page: order timeline
// What happened to the one order the link is for. Times are the ones stored; an event whose time was not recorded
// (orders from before authorizedAt and failedAt existed) has none and is never given a made-up one. Parameters
// start with "t".

export const TIMELINE_PARAMS = ["tshow", "tsort"] as const;

export type TimelineKind = "created" | "authorized" | "failed" | "captured" | "invoice";
export type TimelineEvent = { kind: TimelineKind; at: Date | null; label: string; detail?: string };

export const TIMELINE_SHOWS = [
  { value: "", label: "Everything" },
  { value: "payment", label: "Payment steps" },
  { value: "problems", label: "Failed attempts" },
  { value: "invoice", label: "Tax invoice" },
] as const satisfies readonly Option<string>[];

export const TIMELINE_SORTS = [
  { value: "oldest", label: "Oldest first" },
  { value: "newest", label: "Newest first" },
] as const satisfies readonly Option<string>[];

export type TimelineFilter = { show: (typeof TIMELINE_SHOWS)[number]["value"]; sort: (typeof TIMELINE_SORTS)[number]["value"] };

export function parseTimelineFilter(sp: Params): TimelineFilter {
  return { show: pick(sp, "tshow", values(TIMELINE_SHOWS)), sort: pick(sp, "tsort", values(TIMELINE_SORTS)) };
}

export function isTimelineFiltered(f: TimelineFilter): boolean {
  return Boolean(f.show);
}

type OrderRow = {
  status: "created" | "authorized" | "captured" | "failed";
  createdAt: Date;
  authorizedAt: Date | null;
  failedAt: Date | null;
  capturedAt: Date | null;
  invoice: { number: string; createdAt: Date } | null;
};

/** The order's events in the order they happen. A status reached without a stored time still appears, without one. */
export function orderTimeline(o: OrderRow): TimelineEvent[] {
  const out: TimelineEvent[] = [{ kind: "created", at: o.createdAt, label: "Order created" }];
  if (o.authorizedAt || o.status === "authorized") {
    out.push({ kind: "authorized", at: o.authorizedAt, label: "Payment completed in Razorpay checkout", detail: "awaiting confirmation from Razorpay" });
  }
  if (o.failedAt || o.status === "failed") out.push({ kind: "failed", at: o.failedAt, label: "Payment attempt failed", detail: "latest failed attempt" });
  if (o.capturedAt || o.status === "captured") out.push({ kind: "captured", at: o.capturedAt, label: "Payment received" });
  if (o.invoice) out.push({ kind: "invoice", at: o.invoice.createdAt, label: "Tax invoice issued", detail: o.invoice.number });
  return out;
}

/**
 * Filters and orders the events. Each event sorts by its own time; one without a stored time sorts just after the
 * event before it, so the order stays right without inventing a time.
 */
export function filterTimeline(events: readonly TimelineEvent[], f: TimelineFilter): TimelineEvent[] {
  let last = 0;
  const keyed = events.map((e, i) => {
    if (e.at) last = e.at.getTime();
    return { e, t: e.at ? e.at.getTime() : last, i };
  });
  const keep = keyed.filter(({ e }) =>
    f.show === "payment" ? e.kind !== "invoice" : f.show === "problems" ? e.kind === "failed" : f.show === "invoice" ? e.kind === "invoice" : true,
  );
  keep.sort((a, b) => a.t - b.t || a.i - b.i);
  if (f.sort === "newest") keep.reverse();
  return keep.map((k) => k.e);
}

// ------------------------------------------------------------------------------------------------ webhook events
// These share the payments page, so their parameters start with "e" to keep the two forms apart.

export const EVENT_SORTS = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
] as const satisfies readonly Option<string>[];

export type EventFilter = { q: string; type: string; outcome: string; sort: (typeof EVENT_SORTS)[number]["value"] };

/** `types` and `outcomes` are the values present in the table; "-" stands for "no outcome recorded". */
export function parseEventFilter(sp: Params, types: readonly string[], outcomes: readonly string[]): EventFilter {
  const type = param(sp, "etype");
  const outcome = param(sp, "eout");
  return {
    q: textParam(sp, "eq"),
    type: types.includes(type) ? type : "",
    outcome: outcome === "-" || outcomes.includes(outcome) ? outcome : "",
    sort: pick(sp, "esort", values(EVENT_SORTS)),
  };
}

export function isEventFiltered(f: EventFilter): boolean {
  return Boolean(f.q || f.type || f.outcome);
}

export function eventWhere(f: EventFilter): Prisma.WebhookEventWhereInput {
  const and: Prisma.WebhookEventWhereInput[] = [];
  for (const w of words(f.q)) {
    and.push({ OR: [{ eventId: { contains: w, mode: "insensitive" } }, { payloadSha256: { startsWith: w.toLowerCase() } }] });
  }
  if (f.type) and.push({ eventType: f.type });
  if (f.outcome === "-") and.push({ outcome: null });
  else if (f.outcome) and.push({ outcome: f.outcome });
  return and.length ? { AND: and } : {};
}

export function eventOrderBy(f: EventFilter): Prisma.WebhookEventOrderByWithRelationInput[] {
  return f.sort === "oldest" ? [{ receivedAt: "asc" }, { id: "asc" }] : [{ receivedAt: "desc" }, { id: "asc" }];
}

// ------------------------------------------------------------------------------------------------ audit log

export const AUDIT_SORTS = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
] as const satisfies readonly Option<string>[];

export type AuditFilter = {
  q: string;
  admin: string;
  action: string;
  from: IstDate | "";
  to: IstDate | "";
  sort: (typeof AUDIT_SORTS)[number]["value"];
};

/** `admin` is an admin user id from the page's list, or "system" for records written without a signed-in admin. */
export function parseAuditFilter(sp: Params, adminIds: readonly string[], actions: readonly string[]): AuditFilter {
  const admin = param(sp, "admin");
  const action = param(sp, "action");
  return {
    q: textParam(sp, "q"),
    admin: admin === "system" || adminIds.includes(admin) ? admin : "",
    action: actions.includes(action) ? action : "",
    from: dateParam(sp, "from"),
    to: dateParam(sp, "to"),
    sort: pick(sp, "sort", values(AUDIT_SORTS)),
  };
}

export function isAuditFiltered(f: AuditFilter): boolean {
  return Boolean(f.q || f.admin || f.action || f.from || f.to);
}

export function auditWhere(f: AuditFilter): Prisma.AdminAuditLogWhereInput {
  const and: Prisma.AdminAuditLogWhereInput[] = [];
  for (const w of words(f.q)) {
    and.push({
      OR: [
        { action: { contains: w, mode: "insensitive" } },
        { targetType: { contains: w, mode: "insensitive" } },
        { targetId: { contains: w, mode: "insensitive" } },
        { adminUser: { is: { email: { contains: w, mode: "insensitive" } } } },
      ],
    });
  }
  if (f.admin === "system") and.push({ adminUserId: null });
  else if (f.admin) and.push({ adminUserId: f.admin });
  if (f.action) and.push({ action: f.action });
  const range = istDayRange(f.from, f.to);
  if (range) and.push({ at: range });
  return and.length ? { AND: and } : {};
}

export function auditOrderBy(f: AuditFilter): Prisma.AdminAuditLogOrderByWithRelationInput[] {
  return f.sort === "oldest" ? [{ at: "asc" }, { id: "asc" }] : [{ at: "desc" }, { id: "asc" }];
}

// ------------------------------------------------------------------------------------------------ plans

export const PLAN_ACTIVE = [
  { value: "", label: "Active and inactive" },
  { value: "active", label: "Active only" },
  { value: "inactive", label: "Inactive only" },
] as const satisfies readonly Option<string>[];

export const PLAN_KINDS = [
  { value: "", label: "Any kind" },
  { value: "recurring", label: "Recurring" },
  { value: "one_time", label: "One-time" },
  { value: "free", label: "Free" },
] as const satisfies readonly Option<string>[];

export const PLAN_SORTS = [
  { value: "code", label: "Code, A to Z" },
  { value: "name", label: "Name, A to Z" },
  { value: "price", label: "Cheapest monthly seat first" },
  { value: "price_desc", label: "Dearest monthly seat first" },
  { value: "subs", label: "Most subscriptions first" },
] as const satisfies readonly Option<string>[];

export type PlanFilter = {
  q: string;
  active: (typeof PLAN_ACTIVE)[number]["value"];
  kind: (typeof PLAN_KINDS)[number]["value"];
  sort: (typeof PLAN_SORTS)[number]["value"];
};

export function parsePlanFilter(sp: Params): PlanFilter {
  return {
    q: textParam(sp, "q"),
    active: pick(sp, "active", values(PLAN_ACTIVE)),
    kind: pick(sp, "kind", values(PLAN_KINDS)),
    sort: pick(sp, "sort", values(PLAN_SORTS)),
  };
}

export function isPlanFiltered(f: PlanFilter): boolean {
  return Boolean(f.q || f.active || f.kind);
}

export function planWhere(f: PlanFilter): Prisma.PlanWhereInput {
  const and: Prisma.PlanWhereInput[] = [];
  for (const w of words(f.q)) {
    and.push({ OR: [{ code: { contains: w, mode: "insensitive" } }, { name: { contains: w, mode: "insensitive" } }] });
  }
  if (f.active) and.push({ active: f.active === "active" });
  if (f.kind) and.push({ kind: f.kind });
  return and.length ? { AND: and } : {};
}

export function planOrderBy(f: PlanFilter): Prisma.PlanOrderByWithRelationInput[] {
  const byCode: Prisma.PlanOrderByWithRelationInput = { code: "asc" };
  switch (f.sort) {
    case "code":
      return [byCode];
    case "name":
      return [{ name: "asc" }, byCode];
    case "price":
      return [{ perSeatMonthlyPaise: "asc" }, byCode];
    case "price_desc":
      return [{ perSeatMonthlyPaise: "desc" }, byCode];
    case "subs":
      return [{ subscriptions: { _count: "desc" } }, byCode];
  }
}

// ------------------------------------------------------------------------------------------------ releases
// The live/superseded status depends on every release of the channel, so this list is filtered after loading.

export const RELEASE_CHANNELS = [
  { value: "", label: "Both channels" },
  { value: "stable", label: "Stable" },
  { value: "beta", label: "Beta" },
] as const satisfies readonly Option<string>[];

export const RELEASE_STATUSES = [
  { value: "", label: "Any status" },
  { value: "live", label: "Live" },
  { value: "superseded", label: "Superseded" },
  { value: "rolled_back", label: "Rolled back" },
] as const satisfies readonly Option<string>[];

export const RELEASE_SORTS = [
  { value: "newest", label: "Released, newest first" },
  { value: "oldest", label: "Released, oldest first" },
] as const satisfies readonly Option<string>[];

export type ReleaseFilter = {
  q: string;
  channel: (typeof RELEASE_CHANNELS)[number]["value"];
  status: (typeof RELEASE_STATUSES)[number]["value"];
  sort: (typeof RELEASE_SORTS)[number]["value"];
};

export function parseReleaseFilter(sp: Params): ReleaseFilter {
  return {
    q: textParam(sp, "q"),
    channel: pick(sp, "channel", values(RELEASE_CHANNELS)),
    status: pick(sp, "status", values(RELEASE_STATUSES)),
    sort: pick(sp, "sort", values(RELEASE_SORTS)),
  };
}

export function isReleaseFiltered(f: ReleaseFilter): boolean {
  return Boolean(f.q || f.channel || f.status);
}

type ReleaseRow = { version: string; minSupportedVersion: string; channel: string; notes: string; releasedAt: Date };

/** Keeps the matching releases; `statusOf` gives each release's live/superseded/rolled_back status. */
export function filterReleases<T extends ReleaseRow>(rows: readonly T[], statusOf: (r: T) => string | undefined, f: ReleaseFilter): T[] {
  const ws = words(f.q.toLowerCase());
  const out = rows.filter((r) => {
    if (f.channel && r.channel !== f.channel) return false;
    if (f.status && statusOf(r) !== f.status) return false;
    const hay = `${r.version} ${r.minSupportedVersion} ${r.notes}`.toLowerCase();
    return ws.every((w) => hay.includes(w));
  });
  const dir = f.sort === "oldest" ? 1 : -1;
  return out.sort((a, b) => dir * (a.releasedAt.getTime() - b.releasedAt.getTime()));
}

/** Parameter names with a prefix: `prefixed("p", ["q", "sort"])` is `["pq", "psort"]`. */
export function prefixed(prefix: string, keys: readonly string[]): string[] {
  return keys.map((k) => `${prefix}${k}`);
}

// ------------------------------------------------------------------------------------------------ firm page: licence keys
// A firm has a handful of keys, all loaded, so this list is filtered in memory. Parameters start with "k".

export const KEY_PARAMS = ["kq", "kstatus", "kbound", "ksort"] as const;

export const KEY_STATUSES = [
  { value: "", label: "Any status" },
  { value: "active", label: "Active" },
  { value: "revoked", label: "Revoked" },
] as const satisfies readonly Option<string>[];

export const KEY_BINDINGS = [
  { value: "", label: "Any" },
  { value: "bound", label: "Bound to an installation" },
  { value: "unbound", label: "Not bound" },
  { value: "quiet", label: "Bound, not seen for 30 days" },
] as const satisfies readonly Option<string>[];

export const KEY_SORTS = [
  { value: "newest", label: "Newest key first" },
  { value: "oldest", label: "Oldest key first" },
  { value: "seen", label: "Seen most recently first" },
  { value: "seen_oldest", label: "Longest since seen first" },
] as const satisfies readonly Option<string>[];

export const KEY_QUIET_DAYS = 30;

export type KeyFilter = {
  q: string;
  status: (typeof KEY_STATUSES)[number]["value"];
  bound: (typeof KEY_BINDINGS)[number]["value"];
  sort: (typeof KEY_SORTS)[number]["value"];
};

export function parseKeyFilter(sp: Params): KeyFilter {
  return {
    q: textParam(sp, "kq"),
    status: pick(sp, "kstatus", values(KEY_STATUSES)),
    bound: pick(sp, "kbound", values(KEY_BINDINGS)),
    sort: pick(sp, "ksort", values(KEY_SORTS)),
  };
}

export function isKeyFiltered(f: KeyFilter): boolean {
  return Boolean(f.q || f.status || f.bound);
}

type KeyRow = {
  id: string;
  last4: string;
  status: string;
  createdAt: Date;
  installation: { installationId: string; appVersion: string; lastSeenAt: Date } | null;
};

/** Licence keys matching the filter. Unbound keys have never been seen, so they go last in either "seen" order. */
export function filterKeys<T extends KeyRow>(rows: readonly T[], f: KeyFilter, now: Date = new Date()): T[] {
  const ws = words(f.q.toLowerCase());
  const quietBefore = now.getTime() - KEY_QUIET_DAYS * 86_400_000;
  const out = rows.filter((k) => {
    if (f.status && k.status !== f.status) return false;
    const inst = k.installation;
    if (f.bound === "bound" && !inst) return false;
    if (f.bound === "unbound" && inst) return false;
    if (f.bound === "quiet" && !(inst && inst.lastSeenAt.getTime() < quietBefore)) return false;
    const hay = `${k.id} ${k.last4} ${inst?.installationId ?? ""} ${inst?.appVersion ?? ""}`.toLowerCase();
    return ws.every((w) => hay.includes(w));
  });
  const created = (a: T, b: T) => b.createdAt.getTime() - a.createdAt.getTime();
  const seen = (dir: 1 | -1) => (a: T, b: T) => {
    const x = a.installation?.lastSeenAt.getTime();
    const y = b.installation?.lastSeenAt.getTime();
    if (x === undefined || y === undefined) return x === y ? created(a, b) : x === undefined ? 1 : -1;
    return x === y ? created(a, b) : dir * (y - x);
  };
  switch (f.sort) {
    case "newest":
      return out.sort(created);
    case "oldest":
      return out.sort((a, b) => -created(a, b));
    case "seen":
      return out.sort(seen(1));
    case "seen_oldest":
      return out.sort(seen(-1));
  }
}

// ------------------------------------------------------------------------------------------------ firm page: notifications
// Parameters start with "n".

export const NOTE_PARAMS = ["nq", "nsev", "nstate", "nsort"] as const;

export const NOTE_SEVERITIES = [
  { value: "", label: "Any severity" },
  { value: "info", label: "Info" },
  { value: "warning", label: "Warning" },
  { value: "critical", label: "Critical" },
] as const satisfies readonly Option<string>[];

export const NOTE_STATES = [
  { value: "", label: "Showing or expired" },
  { value: "current", label: "Still showing" },
  { value: "expired", label: "Expired" },
] as const satisfies readonly Option<string>[];

export const NOTE_SORTS = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "severity", label: "Most severe first" },
] as const satisfies readonly Option<string>[];

export type NoteFilter = {
  q: string;
  severity: (typeof NOTE_SEVERITIES)[number]["value"];
  state: (typeof NOTE_STATES)[number]["value"];
  sort: (typeof NOTE_SORTS)[number]["value"];
};

export function parseNoteFilter(sp: Params): NoteFilter {
  return {
    q: textParam(sp, "nq"),
    severity: pick(sp, "nsev", values(NOTE_SEVERITIES)),
    state: pick(sp, "nstate", values(NOTE_STATES)),
    sort: pick(sp, "nsort", values(NOTE_SORTS)),
  };
}

export function isNoteFiltered(f: NoteFilter): boolean {
  return Boolean(f.q || f.severity || f.state);
}

/** A notification without an expiry keeps showing. */
export function noteWhere(f: NoteFilter, now: Date): Prisma.NotificationWhereInput {
  const and: Prisma.NotificationWhereInput[] = [];
  for (const w of words(f.q)) {
    and.push({ OR: [{ title: { contains: w, mode: "insensitive" } }, { body: { contains: w, mode: "insensitive" } }] });
  }
  if (f.severity) and.push({ severity: f.severity });
  if (f.state === "current") and.push({ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] });
  else if (f.state === "expired") and.push({ expiresAt: { lte: now } });
  return and.length ? { AND: and } : {};
}

/** Severity sorts by the enum's order (info, warning, critical), so descending puts critical first. */
export function noteOrderBy(f: NoteFilter): Prisma.NotificationOrderByWithRelationInput[] {
  if (f.sort === "oldest") return [{ createdAt: "asc" }, { id: "asc" }];
  if (f.sort === "severity") return [{ severity: "desc" }, { createdAt: "desc" }];
  return [{ createdAt: "desc" }, { id: "asc" }];
}

// ------------------------------------------------------------------------------------------------ dashboard: needs attention
// Built in memory from a bounded query (src/lib/attention.ts). Parameters start with "a". The dashboard's
// "Notifications to all firms" uses the notification filters above.

export const ATTENTION_PARAMS = ["aq", "asev", "akind", "asort"] as const;

export const ATTENTION_SEVERITIES = [
  { value: "", label: "Any" },
  { value: "critical", label: "Urgent" },
  { value: "warning", label: "Check" },
  { value: "info", label: "Upcoming" },
] as const satisfies readonly Option<string>[];

export const ATTENTION_KINDS = [
  { value: "", label: "Any reason" },
  { value: "suspended", label: "Subscription suspended" },
  { value: "ended", label: "Term ended" },
  { value: "overdue", label: "Payment overdue" },
  { value: "renewal", label: "Renewal due" },
  { value: "pending", label: "Waiting for first payment" },
  { value: "quiet", label: "Installation not seen" },
] as const satisfies readonly Option<string>[];

export const ATTENTION_SORTS = [
  { value: "urgent", label: "Most urgent first" },
  { value: "date", label: "Earliest date first" },
  { value: "firm", label: "Firm, A to Z" },
] as const satisfies readonly Option<string>[];

export type AttentionFilter = {
  q: string;
  severity: (typeof ATTENTION_SEVERITIES)[number]["value"];
  kind: (typeof ATTENTION_KINDS)[number]["value"];
  sort: (typeof ATTENTION_SORTS)[number]["value"];
};

export function parseAttentionFilter(sp: Params): AttentionFilter {
  return {
    q: textParam(sp, "aq"),
    severity: pick(sp, "asev", values(ATTENTION_SEVERITIES)),
    kind: pick(sp, "akind", values(ATTENTION_KINDS)),
    sort: pick(sp, "asort", values(ATTENTION_SORTS)),
  };
}

export function isAttentionFiltered(f: AttentionFilter): boolean {
  return Boolean(f.q || f.severity || f.kind);
}

/** How many items there are of each reason ("" counts all), for the option labels. */
export function attentionCounts(items: readonly AttentionItem[]): Record<string, number> {
  const out: Record<string, number> = { "": items.length };
  for (const i of items) out[i.kind] = (out[i.kind] ?? 0) + 1;
  return out;
}

/** Items arrive most urgent first; the other orders keep that as the tie-break (the sort is stable). */
export function filterAttention(items: readonly AttentionItem[], f: AttentionFilter): AttentionItem[] {
  const ws = words(f.q.toLowerCase());
  const out = items.filter(
    (i) =>
      (!f.severity || i.severity === f.severity) &&
      (!f.kind || i.kind === f.kind) &&
      ws.every((w) => `${i.firmName} ${i.text}`.toLowerCase().includes(w)),
  );
  if (f.sort === "date") out.sort((a, b) => a.date.localeCompare(b.date));
  else if (f.sort === "firm") out.sort((a, b) => a.firmName.localeCompare(b.firmName));
  return out;
}

// ------------------------------------------------------------------------------------------------ invoice line items
// An issued invoice never changes; these only choose which of its lines to show and in what order. The invoice page
// uses the prefix "l"; the quote previews on a firm's page use one prefix each.

export const LINE_KEYS = ["q", "kind", "sac", "sort"] as const;

export const LINE_KINDS = [
  { value: "", label: "All lines" },
  { value: "charge", label: "Charges" },
  { value: "credit", label: "Credits and adjustments" },
] as const satisfies readonly Option<string>[];

export const LINE_SORTS = [
  { value: "invoice", label: "As on the invoice" },
  { value: "total_desc", label: "Largest total first" },
  { value: "total", label: "Smallest total first" },
  { value: "description", label: "Description, A to Z" },
] as const satisfies readonly Option<string>[];

export type LineFilter = {
  q: string;
  kind: (typeof LINE_KINDS)[number]["value"];
  sac: string;
  sort: (typeof LINE_SORTS)[number]["value"];
};

/** `sacs` are the SAC codes on this invoice. */
export function parseLineFilter(sp: Params, sacs: readonly string[], prefix = "l"): LineFilter {
  const sac = param(sp, `${prefix}sac`);
  return {
    q: textParam(sp, `${prefix}q`),
    kind: pick(sp, `${prefix}kind`, values(LINE_KINDS)),
    sac: sacs.includes(sac) ? sac : "",
    sort: pick(sp, `${prefix}sort`, values(LINE_SORTS)),
  };
}

export function isLineFiltered(f: LineFilter): boolean {
  return Boolean(f.q || f.kind || f.sac);
}

/** The lines to show, each with its line number on the invoice (from 1). Credits have a negative taxable value. */
export function filterInvoiceLines(lines: readonly InvoiceLine[], f: LineFilter): { line: InvoiceLine; n: number }[] {
  const ws = words(f.q.toLowerCase());
  const out = lines
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => {
      if (f.kind === "charge" && line.taxablePaise < 0) return false;
      if (f.kind === "credit" && line.taxablePaise >= 0) return false;
      if (f.sac && line.sac !== f.sac) return false;
      const hay = `${line.description} ${line.sac}`.toLowerCase();
      return ws.every((w) => hay.includes(w));
    });
  if (f.sort === "total_desc") out.sort((a, b) => b.line.totalPaise - a.line.totalPaise || a.n - b.n);
  else if (f.sort === "total") out.sort((a, b) => a.line.totalPaise - b.line.totalPaise || a.n - b.n);
  else if (f.sort === "description") out.sort((a, b) => a.line.description.localeCompare(b.line.description) || a.n - b.n);
  return out;
}

/** Column totals of the lines shown, in integer paise. */
export function lineSubtotal(lines: readonly InvoiceLine[]): Record<"taxablePaise" | "cgstPaise" | "sgstPaise" | "igstPaise" | "totalPaise", Paise> {
  const col = (k: keyof InvoiceLine) => sumPaise(lines.map((l) => l[k] as Paise), k);
  return { taxablePaise: col("taxablePaise"), cgstPaise: col("cgstPaise"), sgstPaise: col("sgstPaise"), igstPaise: col("igstPaise"), totalPaise: col("totalPaise") };
}

/** Today's date in India, for the renewal filters. */
export function istToday(now: Date = new Date()): IstDate {
  return toIstDate(now);
}
