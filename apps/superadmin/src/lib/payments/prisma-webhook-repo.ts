import { financialYearOf, formatInvoiceNumber, toIstDate, type InvoiceBreakdown } from "@invoice-parser/billing-engine";
import { Prisma, type PrismaClient } from "@prisma/client";
import { getAppConfig } from "../config";
import { paise } from "../db";
import { istToDbDate } from "../ist";
import { applyPurchase, purchaseIntentSchema } from "./intent";
import { graceDaysFor, subscriptionState } from "../billing";
import { invoicePartySnapshot } from "../invoice-parties";
import type { PaymentRecord, WebhookRepo, WebhookTx } from "./webhook";

type Tx = Prisma.TransactionClient;

/** Allocates the next invoice number in the financial year's series (row-locked by the upsert). */
export async function allocateInvoiceNumber(tx: Tx, issueDate: string, prefix: string): Promise<{ number: string; fy: string; sequence: number }> {
  const fy = financialYearOf(issueDate);
  const row = await tx.invoiceSequence.upsert({
    where: { fy: fy.label },
    create: { fy: fy.label, lastNumber: 1 },
    update: { lastNumber: { increment: 1 } },
  });
  return { number: formatInvoiceNumber(prefix, fy, row.lastNumber), fy: fy.label, sequence: row.lastNumber };
}

class PrismaWebhookTx implements WebhookTx {
  constructor(private readonly tx: Tx) {}

  async insertEvent(e: { provider: "razorpay"; eventId: string; eventType: string; payloadSha256: string; receivedAt: Date }): Promise<"inserted" | "duplicate"> {
    // ON CONFLICT DO NOTHING keeps the transaction usable when the event id already exists.
    const n = await this.tx.$executeRaw`
      INSERT INTO "WebhookEvent" ("id", "provider", "eventId", "eventType", "payloadSha256", "receivedAt")
      VALUES (${`whe_${e.eventId}`}, ${e.provider}, ${e.eventId}, ${e.eventType}, ${e.payloadSha256}, ${e.receivedAt})
      ON CONFLICT ("provider", "eventId") DO NOTHING`;
    return n === 1 ? "inserted" : "duplicate";
  }

  async markEventProcessed(eventId: string, outcome: string, at: Date): Promise<void> {
    await this.tx.webhookEvent.update({ where: { provider_eventId: { provider: "razorpay", eventId } }, data: { outcome, processedAt: at } });
  }

  async findPaymentByOrderId(orderId: string): Promise<PaymentRecord | null> {
    const p = await this.tx.payment.findUnique({ where: { razorpayOrderId: orderId } });
    if (!p) return null;
    return { id: p.id, firmId: p.firmId, status: p.status, amountPaise: paise(p.amountPaise), currency: p.currency, razorpayOrderId: p.razorpayOrderId };
  }

  async markPaymentCaptured(paymentId: string, razorpayPaymentId: string, at: Date): Promise<boolean> {
    const r = await this.tx.payment.updateMany({
      where: { id: paymentId, status: { not: "captured" } },
      data: { status: "captured", razorpayPaymentId, capturedAt: at, failureCode: null },
    });
    return r.count === 1;
  }

  async markPaymentFailed(paymentId: string, razorpayPaymentId: string, failureCode: string | null, at: Date): Promise<void> {
    await this.tx.payment.updateMany({
      where: { id: paymentId, status: { not: "captured" } },
      data: { status: "failed", razorpayPaymentId, failureCode: failureCode?.slice(0, 100) ?? null, failedAt: at },
    });
  }

  async fulfil(paymentId: string, at: Date): Promise<void> {
    const cfg = getAppConfig();
    const { firmId } = await this.tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { firmId: true } });
    // Lock the firm's subscription row first: two payments captured at the same time must apply one after the
    // other, or both would extend the same old term and one renewal would be lost.
    await this.tx.$queryRaw`SELECT "id" FROM "Subscription" WHERE "firmId" = ${firmId} FOR UPDATE`;
    const payment = await this.tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: { firm: { include: { subscription: { include: { plan: true } } } } },
    });
    const sub = payment.firm.subscription;
    if (!sub) throw new Error(`payment ${paymentId}: firm has no subscription`);
    const intent = purchaseIntentSchema.parse(payment.intent);
    const today = toIstDate(at);
    const graceDays = graceDaysFor(payment.firm, sub.plan);
    const next = applyPurchase(subscriptionState(sub), intent, today, graceDays);
    await this.tx.subscription.update({
      where: { id: sub.id },
      data: {
        planId: next.planId,
        seats: next.seats,
        interval: next.interval,
        status: next.status,
        anchorDay: next.anchorDay,
        currentPeriodStart: istToDbDate(next.periodStart),
        currentPeriodEnd: next.periodEnd ? istToDbDate(next.periodEnd) : null,
        pendingSeats: next.pendingSeats,
        updatesUntil: next.updatesUntil ? istToDbDate(next.updatesUntil) : null,
        // The order carried the one-time setup fee: it is now paid.
        ...((intent.setupFeePaise ?? 0) > 0 ? { setupFeePaidAt: at } : {}),
      },
    });
    if (sub.pendingSeats !== null && next.pendingSeats === null && intent.purpose !== "renewal") {
      // A paid seat increase or plan change cancels a scheduled seat decrease (see applyPurchase). Recorded in the
      // same transaction; there is no admin user behind a webhook.
      await this.tx.adminAuditLog.create({
        data: {
          adminUserId: null,
          action: "subscription.seat_decrease_cancelled",
          targetType: "firm",
          targetId: payment.firmId,
          details: { paymentId: payment.id, purpose: intent.purpose, cancelledPendingSeats: sub.pendingSeats, seats: next.seats },
        },
      });
    }
    const breakdown = payment.breakdown as unknown as InvoiceBreakdown;
    const num = await allocateInvoiceNumber(this.tx, today, cfg.invoicePrefix);
    await this.tx.invoice.create({
      data: {
        number: num.number,
        fy: num.fy,
        sequence: num.sequence,
        firmId: payment.firmId,
        paymentId: payment.id,
        issueDate: istToDbDate(today),
        ...invoicePartySnapshot(payment.firm, cfg),
        supplierStateCode: breakdown.supplierStateCode,
        customerStateCode: breakdown.customerStateCode,
        taxablePaise: BigInt(breakdown.taxablePaise),
        cgstPaise: BigInt(breakdown.cgstPaise),
        sgstPaise: BigInt(breakdown.sgstPaise),
        igstPaise: BigInt(breakdown.igstPaise),
        totalPaise: BigInt(breakdown.totalPaise),
        breakdown: payment.breakdown as Prisma.InputJsonValue,
      },
    });
  }
}

export class PrismaWebhookRepo implements WebhookRepo {
  constructor(private readonly db: PrismaClient) {}

  transaction<T>(fn: (tx: WebhookTx) => Promise<T>): Promise<T> {
    return this.db.$transaction((tx) => fn(new PrismaWebhookTx(tx)), { timeout: 15_000 });
  }
}
