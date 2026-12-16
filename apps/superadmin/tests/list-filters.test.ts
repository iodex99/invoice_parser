/** Filters and sort orders of the admin lists: only listed values get through, and each turns into the right query. */
import { describe, expect, it } from "vitest";
import { computeGstInvoice } from "@invoice-parser/billing-engine";
import type { AttentionItem, AttentionKind } from "@/lib/attention";
import {
  attentionCounts,
  auditOrderBy,
  auditWhere,
  dateParam,
  eventWhere,
  filterAttention,
  filterInvoiceLines,
  filterKeys,
  filterTimeline,
  isTimelineFiltered,
  orderTimeline,
  filterReleases,
  firmOrderBy,
  firmWhere,
  historyWhere,
  hrefKeeping,
  invoiceOrderBy,
  invoiceWhere,
  isFirmFiltered,
  isKeyFiltered,
  isLineFiltered,
  lineSubtotal,
  istDayRange,
  istToday,
  parseAttentionFilter,
  parseAuditFilter,
  parseEventFilter,
  parseFirmFilter,
  parseHistoryFilter,
  parseTimelineFilter,
  parseReceiptFilter,
  parseReceiptLineFilter,
  filterReceiptLines,
  isReceiptLineFiltered,
  receiptLines,
  isReceiptFiltered,
  receiptWhere,
  parseInvoiceFilter,
  parseKeyFilter,
  parseLineFilter,
  parseNoteFilter,
  parsePaymentFilter,
  parsePlanFilter,
  parseReleaseFilter,
  paymentOrderBy,
  paymentWhere,
  pick,
  planOrderBy,
  planWhere,
  noteOrderBy,
  noteWhere,
  prefixed,
} from "@/lib/list-filters";

describe("query string parsing", () => {
  it("accepts only listed values and falls back to the default", () => {
    expect(pick({ sort: "amount" }, "sort", ["newest", "amount"] as const)).toBe("amount");
    expect(pick({ sort: "createdAt; drop" }, "sort", ["newest", "amount"] as const)).toBe("newest");
    expect(pick({ sort: ["amount", "newest"] }, "sort", ["newest", "amount"] as const)).toBe("amount");
    expect(pick({}, "sort", ["newest", "amount"] as const)).toBe("newest");
  });

  it("takes real calendar dates only", () => {
    expect(dateParam({ from: "2026-12-01" }, "from")).toBe("2026-12-01");
    expect(dateParam({ from: "2026-02-30" }, "from")).toBe("");
    expect(dateParam({ from: "01-12-2026" }, "from")).toBe("");
  });

  it("cuts long search text and trims it", () => {
    const f = parsePaymentFilter({ q: `  ${"x".repeat(300)} ` });
    expect(f.q).toHaveLength(100);
  });

  it("uses IST days: 1 Dec means 30 Nov 18:30 UTC up to 2 Dec 18:30 UTC for a one-day range", () => {
    expect(istDayRange("2026-12-01", "2026-12-01")).toEqual({
      gte: new Date("2026-11-30T18:30:00Z"),
      lt: new Date("2026-12-01T18:30:00Z"),
    });
    expect(istDayRange("", "")).toBeUndefined();
    expect(istToday(new Date("2026-03-31T18:30:00Z"))).toBe("2026-04-01");
  });

  it("clears one form's filters and keeps the other's", () => {
    const sp = { q: "acme", status: "failed", etype: "payment.captured", esort: "oldest" };
    expect(hrefKeeping("/admin/payments", sp, ["eq", "etype", "eout", "esort"])).toBe("/admin/payments?etype=payment.captured&esort=oldest");
    expect(hrefKeeping("/admin/payments", {}, ["q"])).toBe("/admin/payments");
  });
});

describe("firms", () => {
  const plans = ["plan_a", "plan_b"];

  it("accepts plan ids from the page's list, 'none' and two-digit state codes only", () => {
    expect(parseFirmFilter({ plan: "plan_b", state: "27" }, plans)).toMatchObject({ plan: "plan_b", state: "27" });
    expect(parseFirmFilter({ plan: "other", state: "Maharashtra" }, plans)).toMatchObject({ plan: "", state: "" });
    expect(parseFirmFilter({ plan: "none" }, plans).plan).toBe("none");
    expect(isFirmFiltered(parseFirmFilter({ sort: "seats" }, plans))).toBe(false);
    expect(isFirmFiltered(parseFirmFilter({ renewal: "soon" }, plans))).toBe(true);
  });

  it("needs every word typed, in any of name, email, phone or GSTIN", () => {
    const w = firmWhere(parseFirmFilter({ q: "acme  pune" }, plans), "2026-12-15");
    expect(w.AND).toHaveLength(2);
    expect(JSON.stringify(w)).toContain('"gstin":{"contains":"pune","mode":"insensitive"}');
    expect(firmWhere(parseFirmFilter({}, plans), "2026-12-15")).toEqual({});
  });

  it("splits renewals at today and 30 days on (paid until is exclusive)", () => {
    const today = "2026-12-15";
    const end = (renewal: string) => firmWhere(parseFirmFilter({ renewal }, plans), today);
    expect(end("overdue")).toEqual({ AND: [{ subscription: { is: { status: { not: "pending" }, currentPeriodEnd: { lte: new Date("2026-12-15T00:00:00Z") } } } }] });
    expect(end("soon")).toEqual({
      AND: [{ subscription: { is: { status: { not: "pending" }, currentPeriodEnd: { gt: new Date("2026-12-15T00:00:00Z"), lte: new Date("2027-01-14T00:00:00Z") } } } }],
    });
    expect(end("later")).toEqual({ AND: [{ subscription: { is: { status: { not: "pending" }, currentPeriodEnd: { gt: new Date("2027-01-14T00:00:00Z") } } } }] });
    expect(end("no_end")).toEqual({ AND: [{ subscription: { is: { status: { not: "pending" }, currentPeriodEnd: null } } }] });
    expect(end("pending")).toEqual({ AND: [{ subscription: { is: { status: "pending" } } }] });
    expect(end("none")).toEqual({ AND: [{ subscription: { is: null } }] });
  });

  it("filters by status, state and plan together", () => {
    expect(firmWhere(parseFirmFilter({ status: "suspended", state: "29", plan: "plan_a" }, plans), "2026-12-15")).toEqual({
      AND: [{ status: "suspended" }, { stateCode: "29" }, { subscription: { is: { planId: "plan_a" } } }],
    });
  });

  it("sorts with a stable tie-break", () => {
    expect(firmOrderBy(parseFirmFilter({}, plans))).toEqual([{ name: "asc" }, { id: "asc" }]);
    expect(firmOrderBy(parseFirmFilter({ sort: "paid_until" }, plans))).toEqual([{ subscription: { currentPeriodEnd: { sort: "asc", nulls: "last" } } }, { name: "asc" }]);
    expect(firmOrderBy(parseFirmFilter({ sort: "seats" }, plans))[0]).toEqual({ subscription: { seats: "desc" } });
  });
});

describe("invoices", () => {
  it("filters by year, IST issue dates and kind of tax", () => {
    const f = parseInvoiceFilter({ fy: "2026-27", from: "2026-04-01", to: "2026-06-30", tax: "inter" });
    expect(invoiceWhere(f)).toEqual({
      AND: [
        { fy: "2026-27" },
        { issueDate: { gte: new Date("2026-04-01T00:00:00Z"), lte: new Date("2026-06-30T00:00:00Z") } },
        { igstPaise: { gt: 0 } },
      ],
    });
    expect(invoiceWhere(parseInvoiceFilter({ tax: "intra" }))).toEqual({ AND: [{ igstPaise: 0 }] });
    expect(parseInvoiceFilter({ fy: "2026" }).fy).toBe("");
  });

  it("defaults to the latest number first and breaks ties by number", () => {
    expect(invoiceOrderBy(parseInvoiceFilter({}))).toEqual([{ fy: "desc" }, { sequence: "desc" }]);
    expect(invoiceOrderBy(parseInvoiceFilter({ sort: "total_desc" }))).toEqual([{ totalPaise: "desc" }, { fy: "desc" }, { sequence: "desc" }]);
  });
});

describe("payments and webhook events", () => {
  it("searches firm, Razorpay ids, failure code and invoice number", () => {
    const w = paymentWhere(parsePaymentFilter({ q: "order_1" }));
    expect(JSON.stringify(w)).toContain('"razorpayOrderId":{"contains":"order_1"');
    expect(JSON.stringify(w)).toContain('"invoice":{"is":{"number"');
  });

  it("filters by status, purpose, invoice and IST creation days", () => {
    const w = paymentWhere(parsePaymentFilter({ status: "captured", purpose: "renewal", invoiced: "no", from: "2026-12-01" }));
    expect(w).toEqual({
      AND: [{ status: "captured" }, { purpose: "renewal" }, { invoice: { is: null } }, { createdAt: { gte: new Date("2026-11-30T18:30:00Z") } }],
    });
    expect(parsePaymentFilter({ status: "refunded" }).status).toBe("");
  });

  it("sorts by amount with newest as the tie-break", () => {
    expect(paymentOrderBy(parsePaymentFilter({ sort: "amount" }))).toEqual([{ amountPaise: "asc" }, { createdAt: "desc" }]);
  });

  it("keeps webhook filters to the types and outcomes present", () => {
    const e = parseEventFilter({ etype: "payment.captured", eout: "-", eq: "ABC" }, ["payment.captured"], ["processed"]);
    expect(eventWhere(e)).toEqual({
      AND: [
        { OR: [{ eventId: { contains: "ABC", mode: "insensitive" } }, { payloadSha256: { startsWith: "abc" } }] },
        { eventType: "payment.captured" },
        { outcome: null },
      ],
    });
    expect(parseEventFilter({ etype: "x", eout: "y" }, ["payment.captured"], ["processed"])).toMatchObject({ type: "", outcome: "" });
  });
});

describe("audit log", () => {
  it("filters by admin, system records, action and IST days", () => {
    const f = parseAuditFilter({ admin: "adm_1", action: "firm.create", to: "2026-12-15" }, ["adm_1"], ["firm.create"]);
    expect(auditWhere(f)).toEqual({
      AND: [{ adminUserId: "adm_1" }, { action: "firm.create" }, { at: { lt: new Date("2026-12-15T18:30:00Z") } }],
    });
    expect(auditWhere(parseAuditFilter({ admin: "system" }, [], []))).toEqual({ AND: [{ adminUserId: null }] });
    expect(parseAuditFilter({ admin: "someone", action: "drop" }, ["adm_1"], ["firm.create"])).toMatchObject({ admin: "", action: "" });
    expect(auditOrderBy(parseAuditFilter({ sort: "oldest" }, [], []))[0]).toEqual({ at: "asc" });
  });
});

describe("plans", () => {
  it("filters active plans and sorts by subscriptions", () => {
    expect(planWhere(parsePlanFilter({ active: "inactive" }))).toEqual({ AND: [{ active: false }] });
    expect(planOrderBy(parsePlanFilter({ sort: "subs" }))).toEqual([{ subscriptions: { _count: "desc" } }, { code: "asc" }]);
  });
});

describe("releases", () => {
  const rows = [
    { id: "a", version: "0.1.0", minSupportedVersion: "0.1.0", channel: "stable", notes: "First", releasedAt: new Date("2026-10-01T00:00:00Z") },
    { id: "b", version: "0.2.0", minSupportedVersion: "0.1.0", channel: "stable", notes: "Phone capture", releasedAt: new Date("2026-11-01T00:00:00Z") },
    { id: "c", version: "0.3.0-beta.1", minSupportedVersion: "0.2.0", channel: "beta", notes: "Try it", releasedAt: new Date("2026-12-01T00:00:00Z") },
  ];
  const status: Record<string, string> = { a: "superseded", b: "live", c: "live" };
  const run = (sp: Record<string, string>) => filterReleases(rows, (r) => status[r.id], parseReleaseFilter(sp)).map((r) => r.id);

  it("filters by channel, status and text, newest first by default", () => {
    expect(run({})).toEqual(["c", "b", "a"]);
    expect(run({ channel: "stable" })).toEqual(["b", "a"]);
    expect(run({ status: "live", sort: "oldest" })).toEqual(["b", "c"]);
    expect(run({ q: "PHONE" })).toEqual(["b"]);
    expect(run({ q: "0.1.0 first" })).toEqual(["a"]);
  });
});

describe("firm page tables", () => {
  it("reads prefixed parameters, so the page's four forms do not collide", () => {
    const sp = { pstatus: "failed", status: "captured", ify: "2026-27", fy: "2025-26", isort: "total" };
    expect(parsePaymentFilter(sp, "p").status).toBe("failed");
    expect(parseInvoiceFilter(sp, "i")).toMatchObject({ fy: "2026-27", sort: "total" });
    expect(prefixed("p", ["q", "sort"])).toEqual(["pq", "psort"]);
  });

  const now = new Date("2026-12-15T06:00:00Z");
  const key = (id: string, created: string, inst?: { seen: string; version?: string }, status = "active") => ({
    id,
    last4: id.slice(-4).toUpperCase(),
    status,
    createdAt: new Date(created),
    installation: inst ? { installationId: `inst-${id}`, appVersion: inst.version ?? "0.2.0", lastSeenAt: new Date(inst.seen) } : null,
  });
  const keys = [
    key("lic_aaaa", "2026-01-01T00:00:00Z", { seen: "2026-12-14T00:00:00Z" }),
    key("lic_bbbb", "2026-02-01T00:00:00Z", { seen: "2026-10-01T00:00:00Z", version: "0.1.0" }),
    key("lic_cccc", "2026-03-01T00:00:00Z"),
    key("lic_dddd", "2026-04-01T00:00:00Z", undefined, "revoked"),
  ];
  const ids = (sp: Record<string, string>) => filterKeys(keys, parseKeyFilter(sp), now).map((k) => k.id);

  it("filters licence keys by status, installation and text", () => {
    expect(ids({})).toEqual(["lic_dddd", "lic_cccc", "lic_bbbb", "lic_aaaa"]);
    expect(ids({ kstatus: "revoked" })).toEqual(["lic_dddd"]);
    expect(ids({ kbound: "bound" })).toEqual(["lic_bbbb", "lic_aaaa"]);
    expect(ids({ kbound: "unbound", kstatus: "active" })).toEqual(["lic_cccc"]);
    expect(ids({ kbound: "quiet" })).toEqual(["lic_bbbb"]);
    expect(ids({ kq: "0.1.0" })).toEqual(["lic_bbbb"]);
    expect(ids({ kq: "AAAA" })).toEqual(["lic_aaaa"]);
    expect(isKeyFiltered(parseKeyFilter({ ksort: "seen" }))).toBe(false);
  });

  it("sorts by last seen with never-seen keys last either way", () => {
    expect(ids({ ksort: "seen" })).toEqual(["lic_aaaa", "lic_bbbb", "lic_dddd", "lic_cccc"]);
    expect(ids({ ksort: "seen_oldest" })).toEqual(["lic_bbbb", "lic_aaaa", "lic_dddd", "lic_cccc"]);
    expect(ids({ ksort: "oldest" })).toEqual(["lic_aaaa", "lic_bbbb", "lic_cccc", "lic_dddd"]);
  });

  it("filters notifications by severity and whether they still show", () => {
    expect(noteWhere(parseNoteFilter({ nsev: "critical", nstate: "current" }), now)).toEqual({
      AND: [{ severity: "critical" }, { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
    });
    expect(noteWhere(parseNoteFilter({ nstate: "expired" }), now)).toEqual({ AND: [{ expiresAt: { lte: now } }] });
    expect(noteOrderBy(parseNoteFilter({ nsort: "severity" }))).toEqual([{ severity: "desc" }, { createdAt: "desc" }]);
    expect(parseNoteFilter({ nsev: "urgent" }).severity).toBe("");
  });
});

describe("dashboard: needs attention", () => {
  const item = (firmName: string, severity: "critical" | "warning" | "info", kind: AttentionKind, date: string, text: string): AttentionItem => ({
    firmId: firmName.toLowerCase(),
    firmName,
    severity,
    kind,
    date,
    text,
  });
  // as attentionItems returns them: most urgent first, then firm
  const items = [
    item("Beta", "critical", "ended", "2026-12-07", "Term ended today (07-12-2026)."),
    item("Gamma", "critical", "suspended", "2027-01-01", "Subscription suspended: the app is read-only."),
    item("Alpha", "warning", "quiet", "2026-10-20", "Installation not seen for 48 days (version 0.1.0)."),
    item("Alpha", "info", "renewal", "2026-12-15", "Renewal due in 8 days (15-12-2026)."),
  ];
  const run = (sp: Record<string, string>) => filterAttention(items, parseAttentionFilter(sp)).map((i) => `${i.firmName}:${i.kind}`);

  it("filters by severity, reason and text", () => {
    expect(run({})).toEqual(["Beta:ended", "Gamma:suspended", "Alpha:quiet", "Alpha:renewal"]);
    expect(run({ asev: "critical" })).toEqual(["Beta:ended", "Gamma:suspended"]);
    expect(run({ akind: "quiet" })).toEqual(["Alpha:quiet"]);
    expect(run({ aq: "alpha renewal" })).toEqual(["Alpha:renewal"]);
    expect(run({ akind: "overdue" })).toEqual([]);
    expect(parseAttentionFilter({ akind: "deleted", asort: "x" })).toMatchObject({ kind: "", sort: "urgent" });
  });

  it("sorts by date or firm, keeping urgency as the tie-break", () => {
    expect(run({ asort: "date" })).toEqual(["Alpha:quiet", "Beta:ended", "Alpha:renewal", "Gamma:suspended"]);
    expect(run({ asort: "firm" })).toEqual(["Alpha:quiet", "Alpha:renewal", "Beta:ended", "Gamma:suspended"]);
  });

  it("counts each reason for the option labels", () => {
    expect(attentionCounts(items)).toEqual({ "": 4, ended: 1, suspended: 1, quiet: 1, renewal: 1 });
  });
});

describe("invoice line items", () => {
  const b = computeGstInvoice(
    [
      { description: "Professional plan, 3 seats", taxablePaise: 300_000 },
      { description: "Base fee", taxablePaise: 80_000, sac: "998399" },
      { description: "Credit: unused days", taxablePaise: -30_000 },
    ],
    { supplierStateCode: "27", customerStateCode: "27" },
  );
  const sacs = [...new Set(b.lines.map((l) => l.sac))];
  const run = (sp: Record<string, string>) => filterInvoiceLines(b.lines, parseLineFilter(sp, sacs)).map((r) => r.n);

  it("keeps the invoice order and line numbers by default", () => {
    expect(run({})).toEqual([1, 2, 3]);
    expect(isLineFiltered(parseLineFilter({ lsort: "total" }, sacs))).toBe(false);
  });

  it("filters charges, credits, SAC and text", () => {
    expect(run({ lkind: "credit" })).toEqual([3]);
    expect(run({ lkind: "charge" })).toEqual([1, 2]);
    expect(run({ lsac: "998399" })).toEqual([2]);
    expect(parseLineFilter({ lsac: "000000" }, sacs).sac).toBe("");
    expect(run({ lq: "SEATS" })).toEqual([1]);
    expect(run({ lq: "nothing" })).toEqual([]);
  });

  it("reads each quote preview's own prefixed parameters", () => {
    const sp = { ckind: "credit", lkind: "charge", rsort: "total" };
    expect(parseLineFilter(sp, sacs, "c").kind).toBe("credit");
    expect(parseLineFilter(sp, sacs).kind).toBe("charge");
    expect(parseLineFilter(sp, sacs, "r")).toMatchObject({ kind: "", sort: "total" });
  });

  it("sorts by total or description", () => {
    expect(run({ lsort: "total_desc" })).toEqual([1, 2, 3]);
    expect(run({ lsort: "total" })).toEqual([3, 2, 1]);
    expect(run({ lsort: "description" })).toEqual([2, 3, 1]);
  });

  it("subtotals the lines shown in integer paise, matching the invoice when all are shown", () => {
    const all = lineSubtotal(b.lines);
    expect(all).toEqual({ taxablePaise: b.taxablePaise, cgstPaise: b.cgstPaise, sgstPaise: b.sgstPaise, igstPaise: b.igstPaise, totalPaise: b.totalPaise });
    const charges = lineSubtotal(filterInvoiceLines(b.lines, parseLineFilter({ lkind: "charge" }, sacs)).map((r) => r.line));
    expect(charges.taxablePaise).toBe(380_000);
    expect(Number.isInteger(charges.cgstPaise)).toBe(true);
  });
});

describe("pay page: the firm's payments", () => {
  it("is always scoped to the firm and searches invoice numbers only", () => {
    const f = parseHistoryFilter({ hq: "order_abc", hstatus: "captured", hpurpose: "renewal" });
    expect(historyWhere("firm_1", f)).toEqual({
      AND: [
        { firmId: "firm_1" },
        { invoice: { is: { number: { contains: "order_abc", mode: "insensitive" } } } },
        { status: "captured" },
        { purpose: "renewal" },
      ],
    });
    expect(JSON.stringify(historyWhere("firm_1", f))).not.toContain("razorpay");
    expect(historyWhere("firm_1", parseHistoryFilter({}))).toEqual({ AND: [{ firmId: "firm_1" }] });
  });

  it("ignores the admin-only filters and the firm sort", () => {
    expect(parseHistoryFilter({ hinvoiced: "yes", hfrom: "2026-01-01", hsort: "firm", q: "x", status: "failed" })).toEqual({
      q: "",
      status: "",
      purpose: "",
      invoiced: "",
      from: "",
      to: "",
      sort: "newest",
    });
  });
});

describe("pay page receipts", () => {
  it("parses only known values and always limits to the link's firm", () => {
    const f = parseReceiptFilter({ rq: " OM/2026 ", rpurpose: "bribe", rfrom: "02-12-2026", rto: "2026-12-31", rsort: "customer" });
    expect(f).toEqual({ q: "OM/2026", purpose: "", from: "", to: "2026-12-31", sort: "newest" });
    expect(isReceiptFiltered(parseReceiptFilter({ rsort: "total" }))).toBe(false);
    expect(receiptWhere("firm_1", parseReceiptFilter({}))).toEqual({ AND: [{ firmId: "firm_1" }] });
  });
});

describe("pay page receipt lines", () => {
  const gst = { supplierStateCode: "27", customerStateCode: "27" };
  const newer = computeGstInvoice(
    [
      { description: "Pro plan, 4 seats, 1 month", taxablePaise: 400_000 },
      { description: "Goodwill credit", taxablePaise: -50_000 },
    ],
    gst,
  );
  const older = computeGstInvoice([{ description: "Pro plan, 3 seats, 1 month", taxablePaise: 300_000 }], gst);
  const rows = receiptLines([
    { number: "OM/2026-27/0002", issueDate: new Date("2026-12-10T00:00:00Z"), paymentId: "p2", breakdown: newer },
    { number: "OM/2026-27/0001", issueDate: new Date("2026-11-10T00:00:00Z"), paymentId: "p1", breakdown: older },
    { number: "OM/2025-26/0009", issueDate: new Date("2026-03-01T00:00:00Z"), paymentId: null, breakdown: {} },
  ]);
  const numbers = ["OM/2026-27/0002", "OM/2026-27/0001", "OM/2025-26/0009"];
  const show = (sp: Record<string, string>) => filterReceiptLines(rows, parseReceiptLineFilter(sp, numbers)).map((r) => `${r.number.slice(-4)}#${r.n}`);

  it("lists each invoice's stored lines, and none for an invoice without a breakdown", () => {
    expect(rows.map((r) => `${r.number.slice(-4)}#${r.n}`)).toEqual(["0002#1", "0002#2", "0001#1"]);
    expect(rows[1]!.line.totalPaise).toBe(-59_000);
  });

  it("filters by description, invoice and kind, and sorts", () => {
    expect(show({})).toEqual(["0002#1", "0002#2", "0001#1"]);
    expect(show({ rlsort: "oldest" })).toEqual(["0001#1", "0002#1", "0002#2"]);
    expect(show({ rlsort: "total" })).toEqual(["0002#2", "0001#1", "0002#1"]);
    expect(show({ rlsort: "description" })).toEqual(["0002#2", "0001#1", "0002#1"]);
    expect(show({ rlq: "seats" })).toEqual(["0002#1", "0001#1"]);
    expect(show({ rlq: "OM/2026" })).toEqual([]); // descriptions only
    expect(show({ rlinv: "OM/2026-27/0001" })).toEqual(["0001#1"]);
    expect(show({ rlkind: "credit" })).toEqual(["0002#2"]);
  });

  it("ignores an invoice number that is not listed and unknown values", () => {
    const f = parseReceiptLineFilter({ rlinv: "OM/2026-27/9999", rlkind: "refund", rlsort: "random" }, numbers);
    expect(f).toEqual({ q: "", inv: "", kind: "", sort: "newest" });
    expect(isReceiptLineFiltered(f)).toBe(false);
  });
});

describe("pay page order timeline", () => {
  const at = (iso: string) => new Date(iso);
  const order = {
    status: "captured" as const,
    createdAt: at("2026-12-01T05:00:00Z"),
    authorizedAt: null,
    failedAt: at("2026-12-01T05:10:00Z"),
    capturedAt: at("2026-12-01T05:20:00Z"),
    invoice: { number: "OM/2026-27/0007", createdAt: at("2026-12-01T05:21:00Z") },
  };

  it("lists only what happened, with no made-up times", () => {
    const events = orderTimeline(order);
    expect(events.map((e) => e.kind)).toEqual(["created", "failed", "captured", "invoice"]);
    expect(events.find((e) => e.kind === "invoice")?.detail).toBe("OM/2026-27/0007");
    const open = orderTimeline({ ...order, status: "created", failedAt: null, capturedAt: null, invoice: null });
    expect(open.map((e) => e.kind)).toEqual(["created"]);
    // An order from before the times were recorded still shows its step, without a time.
    const old = orderTimeline({ ...order, status: "authorized", failedAt: null, capturedAt: null, invoice: null });
    expect(old.map((e) => [e.kind, e.at])).toEqual([["created", order.createdAt], ["authorized", null]]);
  });

  it("filters, sorts, and keeps an event without a time next to the one before it", () => {
    const events = orderTimeline({ ...order, failedAt: null, status: "captured" });
    const withGap = [...events.slice(0, 1), { kind: "failed" as const, at: null, label: "x" }, ...events.slice(1)];
    expect(filterTimeline(withGap, parseTimelineFilter({})).map((e) => e.kind)).toEqual(["created", "failed", "captured", "invoice"]);
    expect(filterTimeline(withGap, parseTimelineFilter({ tsort: "newest" })).map((e) => e.kind)).toEqual(["invoice", "captured", "failed", "created"]);
    expect(filterTimeline(withGap, parseTimelineFilter({ tshow: "payment" })).map((e) => e.kind)).toEqual(["created", "failed", "captured"]);
    expect(filterTimeline(withGap, parseTimelineFilter({ tshow: "problems" })).map((e) => e.kind)).toEqual(["failed"]);
    expect(filterTimeline(withGap, parseTimelineFilter({ tshow: "invoice" })).map((e) => e.kind)).toEqual(["invoice"]);
  });

  it("ignores unknown values", () => {
    const f = parseTimelineFilter({ tshow: "everything", tsort: "sideways" });
    expect(f).toEqual({ show: "", sort: "oldest" });
    expect(isTimelineFiltered(f)).toBe(false);
  });
});
