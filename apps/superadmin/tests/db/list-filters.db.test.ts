/**
 * The admin list filters and sort orders run against PostgreSQL (CI job "control plane database"): relation
 * filters, nulls and IST day ranges behave as the unit tests expect. Every table it uses is emptied first.
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  auditOrderBy,
  auditWhere,
  firmOrderBy,
  firmWhere,
  historyWhere,
  invoiceOrderBy,
  invoiceWhere,
  noteOrderBy,
  noteWhere,
  parseAuditFilter,
  parseFirmFilter,
  parseHistoryFilter,
  parseInvoiceFilter,
  parseNoteFilter,
  parsePaymentFilter,
  parsePlanFilter,
  parseReceiptFilter,
  paymentOrderBy,
  paymentWhere,
  planOrderBy,
  planWhere,
  receiptOrderBy,
  receiptWhere,
} from "@/lib/list-filters";

const url = process.env.TEST_DATABASE_URL;
const TODAY = "2026-12-15";
const day = (s: string): Date => new Date(`${s}T00:00:00.000Z`);

describe.skipIf(!url)("admin list filters with PostgreSQL", () => {
  let db: PrismaClient;
  let plans: { pro: string; basic: string };
  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url });
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE "Notification", "AdminAuditLog", "AdminUser", "Invoice", "Payment", "IssuedToken", "Installation", "LicenseKey", "Subscription", "Firm", "Plan" CASCADE',
    );
    const pro = await db.plan.create({ data: { code: "pro", name: "Pro", perSeatMonthlyPaise: 100_000n, perSeatAnnualPaise: 1_000_000n } });
    const basic = await db.plan.create({
      data: { code: "basic", name: "Basic", perSeatMonthlyPaise: 50_000n, perSeatAnnualPaise: 500_000n, active: false },
    });
    plans = { pro: pro.id, basic: basic.id };
    const mk = async (name: string, stateCode: string, sub?: { plan: string; seats: number; end: string }) => {
      const firm = await db.firm.create({ data: { name, contactEmail: `${name.toLowerCase().replace(/\s/g, "")}@example.invalid`, stateCode } });
      if (sub) {
        await db.subscription.create({
          data: {
            firmId: firm.id,
            planId: sub.plan,
            seats: sub.seats,
            interval: "month",
            anchorDay: 1,
            currentPeriodStart: day("2026-11-01"),
            currentPeriodEnd: day(sub.end),
          },
        });
      }
      return firm;
    };
    const lapsed = await mk("Lapsed and Co", "27", { plan: pro.id, seats: 3, end: TODAY });
    await mk("Soon Associates", "29", { plan: pro.id, seats: 8, end: "2027-01-10" });
    await mk("Later LLP", "27", { plan: basic.id, seats: 1, end: "2027-06-01" });
    await mk("Trial Firm", "07");
    const pay = async (order: string, status: "created" | "captured", amount: bigint, createdAt: string) =>
      db.payment.create({
        data: {
          firmId: lapsed.id,
          purpose: "renewal",
          status,
          amountPaise: amount,
          razorpayOrderId: order,
          payTokenHash: order.padEnd(64, "0"),
          intent: {},
          breakdown: {},
          createdAt: new Date(createdAt),
        },
      });
    const paid = await pay("order_paid", "captured", 354_000n, "2026-12-01T19:00:00Z"); // 02-12-2026 00:30 IST
    await pay("order_open", "created", 118_000n, "2026-12-01T18:00:00Z"); // 01-12-2026 23:30 IST
    const invoice = (number: string, sequence: number, issueDate: string, taxable: bigint, igst: bigint, paymentId?: string) =>
      db.invoice.create({
        data: {
          number,
          fy: "2026-27",
          sequence,
          firmId: lapsed.id,
          paymentId,
          issueDate: day(issueDate),
          customerName: "Lapsed and Co",
          supplierStateCode: "27",
          customerStateCode: igst > 0n ? "29" : "27",
          taxablePaise: taxable,
          cgstPaise: igst > 0n ? 0n : (taxable * 9n) / 100n,
          sgstPaise: igst > 0n ? 0n : (taxable * 9n) / 100n,
          igstPaise: igst,
          totalPaise: taxable + (igst > 0n ? igst : (taxable * 18n) / 100n),
          breakdown: {},
        },
      });
    await invoice("OM/2026-27/0001", 1, "2026-12-02", 300_000n, 0n, paid.id);
    await invoice("OM/2026-27/0002", 2, "2026-12-10", 400_000n, 72_000n);
  });

  const firmNames = async (sp: Record<string, string>) =>
    (await db.firm.findMany({ where: firmWhere(parseFirmFilter(sp, Object.values(plans)), TODAY), orderBy: firmOrderBy(parseFirmFilter(sp, [])) })).map(
      (f) => f.name,
    );

  it("filters firms by renewal, plan, state and text", async () => {
    expect(await firmNames({ renewal: "overdue" })).toEqual(["Lapsed and Co"]);
    expect(await firmNames({ renewal: "soon" })).toEqual(["Soon Associates"]);
    expect(await firmNames({ renewal: "later" })).toEqual(["Later LLP"]);
    expect(await firmNames({ renewal: "none" })).toEqual(["Trial Firm"]);
    expect(await firmNames({ plan: plans.pro })).toEqual(["Lapsed and Co", "Soon Associates"]);
    expect(await firmNames({ plan: "none" })).toEqual(["Trial Firm"]);
    expect(await firmNames({ state: "27" })).toEqual(["Lapsed and Co", "Later LLP"]);
    expect(await firmNames({ q: "associates@example" })).toEqual(["Soon Associates"]);
  });

  it("sorts firms by paid-until date and seats through the subscription", async () => {
    expect((await firmNames({ sort: "paid_until" })).slice(0, 3)).toEqual(["Lapsed and Co", "Soon Associates", "Later LLP"]);
    expect((await firmNames({ sort: "seats" })).filter((n) => n !== "Trial Firm")).toEqual(["Soon Associates", "Lapsed and Co", "Later LLP"]);
  });

  it("filters payments by IST day, invoice and invoice number", async () => {
    const orders = async (sp: Record<string, string>) =>
      (await db.payment.findMany({ where: paymentWhere(parsePaymentFilter(sp)), orderBy: paymentOrderBy(parsePaymentFilter(sp)) })).map(
        (p) => p.razorpayOrderId,
      );
    expect(await orders({ from: "2026-12-02", to: "2026-12-02" })).toEqual(["order_paid"]);
    expect(await orders({ from: "2026-12-01", to: "2026-12-01" })).toEqual(["order_open"]);
    expect(await orders({ invoiced: "no" })).toEqual(["order_open"]);
    expect(await orders({ q: "0001" })).toEqual(["order_paid"]);
    expect(await orders({ q: "lapsed", sort: "amount" })).toEqual(["order_open", "order_paid"]);
  });

  it("filters invoices by issue date and kind of tax", async () => {
    const numbers = async (sp: Record<string, string>) =>
      (await db.invoice.findMany({ where: invoiceWhere(parseInvoiceFilter(sp)), orderBy: invoiceOrderBy(parseInvoiceFilter(sp)) })).map((i) => i.number);
    expect(await numbers({})).toEqual(["OM/2026-27/0002", "OM/2026-27/0001"]);
    expect(await numbers({ tax: "inter" })).toEqual(["OM/2026-27/0002"]);
    expect(await numbers({ tax: "intra" })).toEqual(["OM/2026-27/0001"]);
    expect(await numbers({ to: "2026-12-02" })).toEqual(["OM/2026-27/0001"]);
    expect(await numbers({ sort: "total" })).toEqual(["OM/2026-27/0001", "OM/2026-27/0002"]);
  });

  it("filters plans and sorts by subscriptions", async () => {
    const codes = async (sp: Record<string, string>) =>
      (await db.plan.findMany({ where: planWhere(parsePlanFilter(sp)), orderBy: planOrderBy(parsePlanFilter(sp)) })).map((p) => p.code);
    expect(await codes({ active: "inactive" })).toEqual(["basic"]);
    expect(await codes({ sort: "subs" })).toEqual(["pro", "basic"]);
    expect(await codes({ sort: "price" })).toEqual(["basic", "pro"]);
  });

  it("filters the audit log by admin, system records and IST days", async () => {
    const admin = await db.adminUser.create({ data: { email: "ops@example.invalid", passwordHash: "x", role: "support", totpSecretEnc: "x" } });
    await db.adminAuditLog.create({ data: { adminUserId: admin.id, action: "firm.create", targetType: "firm", targetId: "f1", at: new Date("2026-12-14T19:00:00Z") } });
    await db.adminAuditLog.create({ data: { action: "payment.captured", targetType: "payment", targetId: "p1", at: new Date("2026-12-14T17:00:00Z") } });
    const actions = async (sp: Record<string, string>) => {
      const f = parseAuditFilter(sp, [admin.id], ["firm.create", "payment.captured"]);
      return (await db.adminAuditLog.findMany({ where: auditWhere(f), orderBy: auditOrderBy(f) })).map((l) => l.action);
    };
    expect(await actions({ admin: "system" })).toEqual(["payment.captured"]);
    expect(await actions({ admin: admin.id })).toEqual(["firm.create"]);
    expect(await actions({ q: "ops@" })).toEqual(["firm.create"]);
    // 14-12-2026 19:00 UTC is 15-12-2026 00:30 IST
    expect(await actions({ from: "2026-12-15" })).toEqual(["firm.create"]);
    expect(await actions({ sort: "oldest" })).toEqual(["payment.captured", "firm.create"]);
  });

  it("scopes the firm page's payment filter to the firm and reads its prefixed parameters", async () => {
    const other = await db.firm.create({ data: { name: "Other", contactEmail: "other@example.invalid", stateCode: "27" } });
    await db.payment.create({
      data: { firmId: other.id, purpose: "renewal", status: "captured", amountPaise: 1n, razorpayOrderId: "order_other", payTokenHash: "o".padEnd(64, "0"), intent: {}, breakdown: {} },
    });
    const lapsed = await db.firm.findFirstOrThrow({ where: { name: "Lapsed and Co" } });
    const f = parsePaymentFilter({ pstatus: "captured", status: "created" }, "p");
    const rows = await db.payment.findMany({ where: { AND: [{ firmId: lapsed.id }, paymentWhere(f)] }, orderBy: paymentOrderBy(f) });
    expect(rows.map((p) => p.razorpayOrderId)).toEqual(["order_paid"]);
  });

  it("filters a firm's notifications by expiry and sorts critical first", async () => {
    const firm = await db.firm.findFirstOrThrow({ where: { name: "Trial Firm" } });
    const now = new Date("2026-12-15T06:00:00Z");
    const note = (title: string, severity: "info" | "warning" | "critical", createdAt: string, expiresAt: string | null) =>
      db.notification.create({ data: { firmId: firm.id, title, body: `${title} body`, severity, createdAt: new Date(createdAt), expiresAt: expiresAt ? new Date(expiresAt) : null } });
    await note("Old warning", "warning", "2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z");
    await note("Renewal due", "critical", "2026-12-01T00:00:00Z", null);
    await note("New feature", "info", "2026-12-10T00:00:00Z", "2027-01-10T00:00:00Z");
    const titles = async (sp: Record<string, string>) => {
      const f = parseNoteFilter(sp);
      return (await db.notification.findMany({ where: { AND: [{ firmId: firm.id }, noteWhere(f, now)] }, orderBy: noteOrderBy(f) })).map((n) => n.title);
    };
    expect(await titles({})).toEqual(["New feature", "Renewal due", "Old warning"]);
    expect(await titles({ nsort: "severity" })).toEqual(["Renewal due", "Old warning", "New feature"]);
    expect(await titles({ nstate: "expired" })).toEqual(["Old warning"]);
    expect(await titles({ nstate: "current", nsort: "oldest" })).toEqual(["Renewal due", "New feature"]);
    expect(await titles({ nq: "feature body" })).toEqual(["New feature"]);
  });

  it("shows a pay page only its own firm's payments", async () => {
    const other = await db.firm.create({ data: { name: "Other", contactEmail: "other@example.invalid", stateCode: "27" } });
    await db.payment.create({
      data: { firmId: other.id, purpose: "renewal", status: "captured", amountPaise: 1n, razorpayOrderId: "order_x1", payTokenHash: "x".padEnd(64, "0"), intent: {}, breakdown: {} },
    });
    const lapsed = await db.firm.findFirstOrThrow({ where: { name: "Lapsed and Co" } });
    const orders = async (sp: Record<string, string>) => {
      const f = parseHistoryFilter(sp);
      return (await db.payment.findMany({ where: historyWhere(lapsed.id, f), orderBy: paymentOrderBy(f) })).map((p) => p.razorpayOrderId);
    };
    expect(await orders({})).toEqual(["order_paid", "order_open"]);
    expect(await orders({ hq: "0001" })).toEqual(["order_paid"]);
    expect(await orders({ hq: "order" })).toEqual([]);
    expect(await orders({ hstatus: "created" })).toEqual(["order_open"]);
  });

  it("shows a pay page only its own firm's receipts, filtered and sorted", async () => {
    const other = await db.firm.create({ data: { name: "Other", contactEmail: "other@example.invalid", stateCode: "27" } });
    await db.invoice.create({
      data: {
        number: "OM/2026-27/0003", fy: "2026-27", sequence: 3, firmId: other.id, issueDate: new Date("2026-12-05T00:00:00Z"),
        customerName: "Other", supplierStateCode: "27", customerStateCode: "27",
        taxablePaise: 1n, cgstPaise: 0n, sgstPaise: 0n, igstPaise: 0n, totalPaise: 1n, breakdown: {},
      },
    });
    const lapsed = await db.firm.findFirstOrThrow({ where: { name: "Lapsed and Co" } });
    const receipts = async (sp: Record<string, string>) => {
      const f = parseReceiptFilter(sp);
      return (await db.invoice.findMany({ where: receiptWhere(lapsed.id, f), orderBy: receiptOrderBy(f) })).map((i) => i.number);
    };
    expect(await receipts({})).toEqual(["OM/2026-27/0002", "OM/2026-27/0001"]);
    expect(await receipts({ rsort: "oldest" })).toEqual(["OM/2026-27/0001", "OM/2026-27/0002"]);
    expect(await receipts({ rsort: "total" })).toEqual(["OM/2026-27/0001", "OM/2026-27/0002"]);
    expect(await receipts({ rq: "0003" })).toEqual([]);
    expect(await receipts({ rq: "lapsed" })).toEqual([]); // invoice numbers only, never the buyer's name
    expect(await receipts({ rpurpose: "renewal" })).toEqual(["OM/2026-27/0001"]);
    expect(await receipts({ rfrom: "2026-12-05" })).toEqual(["OM/2026-27/0002"]);
    expect(await receipts({ rto: "2026-12-02" })).toEqual(["OM/2026-27/0001"]);
  });
});
