/**
 * The invoice download routes against PostgreSQL: one PDF for an admin, the accountant's period download, and the
 * firm's own invoice from its payment link (never another firm's). Every table it uses is emptied first.
 */
import { computeGstInvoice } from "@invoice-parser/billing-engine";
import { PrismaClient } from "@prisma/client";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@/lib/license-key";

const url = process.env.TEST_DATABASE_URL;
const ADMIN_TOKEN = "t".repeat(43);
const day = (s: string): Date => new Date(`${s}T00:00:00.000Z`);

const h = vi.hoisted(() => ({ db: null as unknown, cookie: true }));
vi.mock("@/lib/db", () => ({
  get prisma() {
    return h.db;
  },
  paise: (v: bigint) => Number(v),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (h.cookie && n === "__Host-om_admin" ? { value: ADMIN_TOKEN } : undefined), set: () => {}, delete: () => {} }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/config", () => ({
  getAppConfig: () => ({ supplierName: "Off Manual", supplierGstin: "27AAPFU0939F1ZV", supplierAddress: "1 Example Road, Pune", appOrigin: null }),
}));

const adminPdf = await import("@/app/admin/invoices/[id]/pdf/route");
const exportRoute = await import("@/app/admin/invoices/export/route");
const firmPdf = await import("@/app/pay/[token]/invoices/[id]/route");

describe.skipIf(!url)("invoice downloads with PostgreSQL", () => {
  let db: PrismaClient;
  let ids: { a1: string; a2: string; b1: string; tokenA: string; tokenB: string };
  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url });
    h.db = db;
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  beforeEach(async () => {
    h.cookie = true;
    await db.$executeRawUnsafe(
      'TRUNCATE "Notification", "AdminAuditLog", "AdminSession", "AdminUser", "Invoice", "InvoiceSequence", "Payment", "IssuedToken", "Installation", "LicenseKey", "Subscription", "Firm", "Plan" CASCADE',
    );
    const user = await db.adminUser.create({ data: { email: "finance@example.invalid", passwordHash: "x", role: "finance", totpSecretEnc: "x" } });
    await db.adminSession.create({ data: { tokenHash: sha256Hex(ADMIN_TOKEN), adminUserId: user.id, expiresAt: new Date(Date.now() + 3_600_000) } });
    const firmA = await db.firm.create({ data: { name: "Firm A", contactEmail: "a@example.invalid", stateCode: "29", gstin: "29AAGCB7383J1Z4" } });
    const firmB = await db.firm.create({ data: { name: "Firm B", contactEmail: "b@example.invalid", stateCode: "27" } });
    let seq = 0;
    const issue = async (firm: { id: string; name: string; stateCode: string; gstin: string | null }, date: string, token: string) => {
      const b = computeGstInvoice([{ description: "Invoice Parser, 2 seats, 1 year", taxablePaise: 1_600_000 }], { supplierStateCode: "27", customerStateCode: firm.stateCode });
      seq++;
      const payment = await db.payment.create({
        data: {
          firmId: firm.id,
          purpose: "renewal",
          status: "captured",
          amountPaise: BigInt(b.totalPaise),
          razorpayOrderId: `order_${seq}`,
          razorpayPaymentId: `pay_${seq}`,
          payTokenHash: sha256Hex(token),
          intent: {},
          breakdown: b as never,
          capturedAt: new Date(`${date}T06:00:00.000Z`),
        },
      });
      const inv = await db.invoice.create({
        data: {
          number: `OM/2026-27/${String(seq).padStart(4, "0")}`,
          fy: "2026-27",
          sequence: seq,
          firmId: firm.id,
          paymentId: payment.id,
          issueDate: day(date),
          customerName: firm.name,
          customerGstin: firm.gstin,
          customerAddress: null,
          supplierName: "Off Manual",
          supplierGstin: "27AAPFU0939F1ZV",
          supplierAddress: "1 Example Road, Pune",
          supplierStateCode: "27",
          customerStateCode: firm.stateCode,
          taxablePaise: BigInt(b.taxablePaise),
          cgstPaise: BigInt(b.cgstPaise),
          sgstPaise: BigInt(b.sgstPaise),
          igstPaise: BigInt(b.igstPaise),
          totalPaise: BigInt(b.totalPaise),
          breakdown: b as never,
        },
      });
      return inv.id;
    };
    const tokenA = "A".repeat(43);
    const tokenB = "B".repeat(43);
    const a1 = await issue(firmA, "2026-10-15", tokenA);
    const a2 = await issue(firmA, "2026-11-20", "C".repeat(43));
    const b1 = await issue(firmB, "2026-11-25", tokenB);
    ids = { a1, a2, b1, tokenA, tokenB };
  });

  const get = (path: string) => new Request(`http://localhost${path}`);

  it("gives an admin one invoice as a PDF download", async () => {
    const res = await adminPdf.GET(get(`/admin/invoices/${ids.a1}/pdf`), { params: Promise.resolve({ id: ids.a1 }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="Tax-invoice-OM-2026-27-0001.pdf"');
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(strFromU8(new Uint8Array(await res.arrayBuffer()).slice(0, 5))).toBe("%PDF-");
  });

  it("refuses without a session, and for a role that may not see payments", async () => {
    h.cookie = false;
    expect((await adminPdf.GET(get("/"), { params: Promise.resolve({ id: ids.a1 }) })).status).toBe(401);
    expect((await exportRoute.GET(get("/admin/invoices/export"))).status).toBe(401);
    h.cookie = true;
    await db.adminUser.updateMany({ data: { role: "support" } });
    expect((await adminPdf.GET(get("/"), { params: Promise.resolve({ id: ids.a1 }) })).status).toBe(403);
    expect((await exportRoute.GET(get("/admin/invoices/export?period=this_fy"))).status).toBe(403);
  });

  it("downloads exactly the period's invoices in a ZIP, and records the download", async () => {
    const res = await exportRoute.GET(get("/admin/invoices/export?period=custom&from=2026-11-01&to=2026-11-30&format=zip"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="Off-Manual-invoices-01-11-2026-to-30-11-2026.zip"');
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const base = "Off-Manual-invoices-01-11-2026-to-30-11-2026";
    expect(Object.keys(files).filter((f) => f.includes("/pdf/")).sort()).toEqual([`${base}/pdf/Tax-invoice-OM-2026-27-0002.pdf`, `${base}/pdf/Tax-invoice-OM-2026-27-0003.pdf`]);
    const register = strFromU8(files[`${base}/GST-register.csv`]!);
    expect(register).toContain("OM/2026-27/0002,20-11-2026");
    expect(register).toContain("OM/2026-27/0003,25-11-2026,2026-27,Firm B,,B2C,27-Maharashtra,Intra-state");
    expect(register).not.toContain("OM/2026-27/0001");
    const log = await db.adminAuditLog.findMany({ where: { action: "invoice.export" } });
    expect(log.map((l) => l.details)).toEqual([{ from: "2026-11-01", to: "2026-11-30", format: "zip", invoices: 2 }]);
  });

  it("downloads the register alone as a CSV", async () => {
    const res = await exportRoute.GET(get("/admin/invoices/export?period=custom&from=2026-10-01&to=2026-12-31&format=csv"));
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    const csv = await res.text();
    expect(csv.trimEnd().split("\r\n")).toHaveLength(4);
  });

  it("sends the admin back with a reason when a period has no invoice or bad dates", async () => {
    const empty = await exportRoute.GET(get("/admin/invoices/export?period=custom&from=2025-01-01&to=2025-01-31"));
    expect(empty.status).toBe(303);
    expect(empty.headers.get("location")).toBe("http://localhost/admin/invoices?xerr=empty&xfrom=2025-01-01&xto=2025-01-31#export");
    const order = await exportRoute.GET(get("/admin/invoices/export?period=custom&from=2026-12-01&to=2026-11-01"));
    expect(order.headers.get("location")).toBe("http://localhost/admin/invoices?xerr=order#export");
  });

  it("gives a firm its own invoice from any of its payment links, and nothing of another firm", async () => {
    const own = await firmPdf.GET(get("/"), { params: Promise.resolve({ token: ids.tokenA, id: ids.a2 }) });
    expect(own.status).toBe(200);
    expect(own.headers.get("content-type")).toBe("application/pdf");
    const other = await firmPdf.GET(get("/"), { params: Promise.resolve({ token: ids.tokenA, id: ids.b1 }) });
    expect(other.status).toBe(404);
    const unknown = await firmPdf.GET(get("/"), { params: Promise.resolve({ token: "Z".repeat(43), id: ids.a1 }) });
    expect(unknown.status).toBe(404);
    const malformed = await firmPdf.GET(get("/"), { params: Promise.resolve({ token: "short", id: ids.a1 }) });
    expect(malformed.status).toBe(404);
  });
});
