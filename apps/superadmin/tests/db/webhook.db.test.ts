/**
 * Razorpay webhook processing against a real PostgreSQL database (Prisma repository, raw ON CONFLICT insert,
 * row-locked invoice numbering, transactions). Runs only when TEST_DATABASE_URL points at a database that has
 * the committed migrations applied (CI job "control plane database"); every table it uses is emptied first.
 */
import { randomBytes } from "node:crypto";
import { computeGstInvoice } from "@invoice-parser/billing-engine";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getAppConfig } from "@/lib/config";
import { hmacSha256Hex } from "@/lib/payments/razorpay-signature";
import { PrismaWebhookRepo } from "@/lib/payments/prisma-webhook-repo";
import { handleRazorpayWebhook } from "@/lib/payments/webhook";
import { setupFeeForNewOrder } from "@/lib/setup-fee";

const url = process.env.TEST_DATABASE_URL;
const SECRET = "whsec_db_test_placeholder";
const NOW = new Date("2026-11-20T06:00:00Z"); // 20-11-2026 IST

describe.skipIf(!url)("Razorpay webhook with PostgreSQL", () => {
  let db: PrismaClient;

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url });
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE "Invoice", "InvoiceSequence", "WebhookEvent", "Payment", "Subscription", "LicenseKey", "Firm", "Plan", "AdminAuditLog" CASCADE',
    );
  });

  async function seed(orders: string[]): Promise<{ firmId: string; amount: number }> {
    const plan = await db.plan.create({
      data: { code: "pro", name: "Pro", perSeatMonthlyPaise: 100_000n, perSeatAnnualPaise: 1_000_000n },
    });
    const firm = await db.firm.create({ data: { name: "Test Firm (TEST)", contactEmail: "ops@example.invalid", stateCode: "27" } });
    await db.subscription.create({
      data: {
        firmId: firm.id,
        planId: plan.id,
        seats: 3,
        interval: "month",
        anchorDay: 1,
        currentPeriodStart: new Date("2026-11-01T00:00:00Z"),
        currentPeriodEnd: new Date("2026-12-01T00:00:00Z"),
      },
    });
    const breakdown = computeGstInvoice([{ description: "Invoice Parser Pro, 3 seats, 1 month", taxablePaise: 300_000 }], {
      supplierStateCode: "27",
      customerStateCode: "27",
    });
    for (const order of orders) {
      await db.payment.create({
        data: {
          firmId: firm.id,
          purpose: "renewal",
          amountPaise: BigInt(breakdown.totalPaise),
          razorpayOrderId: order,
          payTokenHash: randomBytes(32).toString("hex"),
          intent: { purpose: "renewal", planId: plan.id, planCode: "pro", seats: 3, interval: "month" },
          breakdown: JSON.parse(JSON.stringify(breakdown)),
        },
      });
    }
    return { firmId: firm.id, amount: breakdown.totalPaise };
  }

  function deliver(eventId: string, order: string, payment: string, amount: number, event = "payment.captured") {
    const status = event === "payment.failed" ? "failed" : "captured";
    const raw = new TextEncoder().encode(
      JSON.stringify({
        event,
        payload: { payment: { entity: { id: payment, order_id: order, amount, currency: "INR", status } } },
      }),
    );
    return handleRazorpayWebhook(
      { rawBody: raw, signature: hmacSha256Hex(SECRET, raw), eventId },
      { repo: new PrismaWebhookRepo(db), webhookSecret: SECRET, now: () => NOW },
    );
  }

  it("captures once, extends the subscription and issues one numbered GST invoice", async () => {
    const { firmId, amount } = await seed(["order_DB0001"]);
    const r = await deliver("evt_db_1", "order_DB0001", "pay_DB0001", amount);
    expect(r).toEqual({ status: 200, body: { status: "processed", outcome: "captured" } });

    const sub = await db.subscription.findUniqueOrThrow({ where: { firmId } });
    expect(sub.currentPeriodEnd?.toISOString().slice(0, 10)).toBe("2027-01-01");
    const invoices = await db.invoice.findMany();
    expect(invoices).toHaveLength(1);
    expect(invoices[0]!.number).toBe("OM/2026-27/00001");
    expect(invoices[0]!.totalPaise).toBe(BigInt(amount));
    expect(invoices[0]!.cgstPaise + invoices[0]!.sgstPaise).toBe(54_000n);
    const event = await db.webhookEvent.findFirstOrThrow();
    expect(event.outcome).toBe("captured");

    // the same delivery again is acknowledged and skipped
    expect((await deliver("evt_db_1", "order_DB0001", "pay_DB0001", amount)).body.status).toBe("duplicate");
    // a different event for the same payment does not capture twice
    expect((await deliver("evt_db_2", "order_DB0001", "pay_DB0001", amount)).body.outcome).toBe("already_captured");
    expect(await db.invoice.count()).toBe(1);
    const again = await db.subscription.findUniqueOrThrow({ where: { firmId } });
    expect(again.currentPeriodEnd?.toISOString().slice(0, 10)).toBe("2027-01-01");
  });

  it("records when a payment was captured and when an attempt failed, for the pay page timeline", async () => {
    const { amount } = await seed(["order_DB0030"]);
    expect((await deliver("evt_db_30", "order_DB0030", "pay_DB0030", amount, "payment.failed")).body.outcome).toBe("failed");
    const failed = await db.payment.findFirstOrThrow();
    expect(failed).toMatchObject({ status: "failed", failedAt: NOW, capturedAt: null });
    expect((await deliver("evt_db_31", "order_DB0030", "pay_DB0031", amount)).body.outcome).toBe("captured");
    const paid = await db.payment.findFirstOrThrow();
    // the failed attempt keeps its time once a later attempt succeeds
    expect(paid).toMatchObject({ status: "captured", failedAt: NOW, capturedAt: NOW });
  });

  it("rejects an amount that does not match the order", async () => {
    const { amount } = await seed(["order_DB0002"]);
    const r = await deliver("evt_db_3", "order_DB0002", "pay_DB0002", amount - 100);
    expect(r.body.outcome).toBe("amount_mismatch");
    expect(await db.invoice.count()).toBe(0);
    expect((await db.payment.findFirstOrThrow()).status).toBe("created");
  });

  it("handles concurrent deliveries: one capture per event, no lost renewals, gap-free invoice numbers", async () => {
    const orders = ["order_DB0010", "order_DB0011", "order_DB0012", "order_DB0013"];
    const { firmId, amount } = await seed(orders);
    const results = await Promise.all([
      ...orders.map((o, i) => deliver(`evt_db_c${i}`, o, `pay_DB001${i}`, amount)),
      deliver("evt_db_c0", "order_DB0010", "pay_DB0010", amount), // duplicate of the first, at the same time
    ]);
    const outcomes = results.map((r) => r.body.outcome ?? r.body.status).sort();
    expect(outcomes).toEqual(["captured", "captured", "captured", "captured", "duplicate"]);
    const numbers = (await db.invoice.findMany({ orderBy: { sequence: "asc" } })).map((i) => i.number);
    expect(numbers).toEqual(["OM/2026-27/00001", "OM/2026-27/00002", "OM/2026-27/00003", "OM/2026-27/00004"]);
    // four paid renewals extend the term by four months; none is lost to a concurrent read-modify-write
    const sub = await db.subscription.findUniqueOrThrow({ where: { firmId } });
    expect(sub.currentPeriodEnd?.toISOString().slice(0, 10)).toBe("2027-04-01");
  });

  it("snapshots the buyer's and supplier's details on the invoice, so a later firm edit does not change it", async () => {
    const { firmId, amount } = await seed(["order_DB0020"]);
    await db.firm.update({ where: { id: firmId }, data: { gstin: null, billingAddress: "1 Old Road, Mumbai (TEST)" } });
    expect((await deliver("evt_db_20", "order_DB0020", "pay_DB0020", amount)).body.outcome).toBe("captured");
    await db.firm.update({ where: { id: firmId }, data: { name: "Renamed Firm (TEST)", billingAddress: "9 New Street, Pune (TEST)" } });
    const inv = await db.invoice.findFirstOrThrow();
    const cfg = getAppConfig();
    expect(inv).toMatchObject({
      customerName: "Test Firm (TEST)",
      customerGstin: null,
      customerAddress: "1 Old Road, Mumbai (TEST)",
      customerStateCode: "27",
      supplierName: cfg.supplierName,
      supplierGstin: cfg.supplierGstin,
      supplierAddress: cfg.supplierAddress,
    });
  });

  it("a captured seat increase cancels a scheduled seat decrease and audits it", async () => {
    const { firmId } = await seed([]);
    await db.subscription.update({ where: { firmId }, data: { pendingSeats: 2 } });
    const plan = await db.plan.findFirstOrThrow();
    const breakdown = computeGstInvoice([{ description: "Invoice Parser Pro: +2 seat(s) (TEST)", taxablePaise: 100_000 }], {
      supplierStateCode: "27",
      customerStateCode: "27",
    });
    await db.payment.create({
      data: {
        firmId,
        purpose: "seat_increase",
        amountPaise: BigInt(breakdown.totalPaise),
        razorpayOrderId: "order_DB0030",
        payTokenHash: randomBytes(32).toString("hex"),
        intent: { purpose: "seat_increase", planId: plan.id, planCode: "pro", seats: 5, interval: "month" },
        breakdown: JSON.parse(JSON.stringify(breakdown)),
      },
    });
    expect((await deliver("evt_db_30", "order_DB0030", "pay_DB0030", breakdown.totalPaise)).body.outcome).toBe("captured");
    const sub = await db.subscription.findUniqueOrThrow({ where: { firmId } });
    expect(sub.seats).toBe(5);
    expect(sub.pendingSeats).toBeNull();
    expect(sub.currentPeriodEnd?.toISOString().slice(0, 10)).toBe("2026-12-01");
    const log = await db.adminAuditLog.findFirstOrThrow({ where: { action: "subscription.seat_decrease_cancelled" } });
    expect(log).toMatchObject({ adminUserId: null, targetType: "firm", targetId: firmId });
    expect(log.details).toMatchObject({ purpose: "seat_increase", cancelledPendingSeats: 2, seats: 5 });
  });

  it("starts a one-time licence on its first payment, with no end date, its updates period and the setup fee paid", async () => {
    const plan = await db.plan.create({
      data: {
        code: "once",
        name: "Lifetime",
        kind: "one_time",
        perSeatMonthlyPaise: 0n,
        perSeatAnnualPaise: 0n,
        oneTimePerSeatPaise: 1_000_000n,
        setupFeePaise: 500_000n,
        updatesMonths: 12,
      },
    });
    const firm = await db.firm.create({ data: { name: "Test Firm (TEST)", contactEmail: "ops@example.invalid", stateCode: "27" } });
    const sub = await db.subscription.create({
      data: {
        firmId: firm.id,
        planId: plan.id,
        seats: 2,
        interval: "year",
        status: "pending",
        anchorDay: 20,
        currentPeriodStart: new Date("2026-11-20T00:00:00Z"),
        currentPeriodEnd: null,
      },
    });
    expect(await setupFeeForNewOrder(db, sub, plan, NOW)).toEqual({ fee: 500_000, onOpenLink: false });

    const breakdown = computeGstInvoice(
      [
        { description: "Invoice Parser Lifetime: 2 seat(s), one-time licence", taxablePaise: 2_000_000 },
        { description: "Installation and setup (one-time)", taxablePaise: 500_000 },
      ],
      { supplierStateCode: "27", customerStateCode: "27" },
    );
    await db.payment.create({
      data: {
        firmId: firm.id,
        purpose: "purchase",
        amountPaise: BigInt(breakdown.totalPaise),
        razorpayOrderId: "order_DB0040",
        payTokenHash: randomBytes(32).toString("hex"),
        intent: { purpose: "purchase", planId: plan.id, planCode: "once", seats: 2, interval: "year", kind: "one_time", term: null, updatesMonths: 12, setupFeePaise: 500_000 },
        breakdown: JSON.parse(JSON.stringify(breakdown)),
      },
    });
    // While that link is open, a second link does not ask for the setup fee again.
    expect(await setupFeeForNewOrder(db, sub, plan, NOW)).toEqual({ fee: 0, onOpenLink: true });

    expect((await deliver("evt_db_40", "order_DB0040", "pay_DB0040", breakdown.totalPaise)).body.outcome).toBe("captured");
    const after = await db.subscription.findUniqueOrThrow({ where: { firmId: firm.id } });
    expect(after.status).toBe("active");
    expect(after.currentPeriodEnd).toBeNull();
    expect(after.currentPeriodStart.toISOString().slice(0, 10)).toBe("2026-11-20");
    expect(after.updatesUntil?.toISOString().slice(0, 10)).toBe("2027-11-20");
    expect(after.setupFeePaidAt).toEqual(NOW);
    expect(await setupFeeForNewOrder(db, after, plan, NOW)).toEqual({ fee: 0, onOpenLink: false });
  });
});
