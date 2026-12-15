/**
 * Razorpay webhook processing, independent of the database (see WebhookRepo).
 *
 * 1. Verify X-Razorpay-Signature over the raw body bytes (constant time).
 * 2. Idempotency: the x-razorpay-event-id is inserted into a UNIQUE column inside the same
 *    transaction as the side effects. A duplicate delivery is acknowledged and skipped; a failed
 *    processing attempt rolls back the event row so Razorpay's retry is processed again.
 * 3. payment.captured / order.paid -> mark the payment captured (once), extend the subscription and
 *    create the tax invoice. payment.failed -> mark failed. Other events are acknowledged and ignored.
 *
 * Only ids, amounts, status and Razorpay's short error code are kept; never card/UPI/bank details,
 * and the payload itself is stored only as a sha256 hash.
 */
import { z } from "zod";
import { sha256Hex } from "../license-key";
import { verifyWebhookSignature } from "./razorpay-signature";

export interface PaymentRecord {
  id: string;
  firmId: string;
  status: "created" | "authorized" | "captured" | "failed";
  amountPaise: number;
  currency: string;
  razorpayOrderId: string;
}

export interface WebhookTx {
  /** Inserts the event row; "duplicate" if the (provider, eventId) already exists. */
  insertEvent(e: { provider: "razorpay"; eventId: string; eventType: string; payloadSha256: string; receivedAt: Date }): Promise<"inserted" | "duplicate">;
  markEventProcessed(eventId: string, outcome: string, at: Date): Promise<void>;
  findPaymentByOrderId(orderId: string): Promise<PaymentRecord | null>;
  /** Transitions the payment to captured. Returns false if it was already captured (no-op). */
  markPaymentCaptured(paymentId: string, razorpayPaymentId: string, at: Date): Promise<boolean>;
  /** Marks the payment failed unless it is already captured, recording when the failure was reported. */
  markPaymentFailed(paymentId: string, razorpayPaymentId: string, failureCode: string | null, at: Date): Promise<void>;
  /** Applies the purchase to the subscription and issues the invoice. */
  fulfil(paymentId: string, at: Date): Promise<void>;
}

export interface WebhookRepo {
  transaction<T>(fn: (tx: WebhookTx) => Promise<T>): Promise<T>;
}

export interface WebhookInput {
  rawBody: Uint8Array;
  signature: string | null;
  eventId: string | null;
}

export interface WebhookResult {
  status: number;
  body: { status: string; outcome?: string };
}

const paymentEntity = z.object({
  id: z.string().regex(/^pay_[A-Za-z0-9]+$/),
  order_id: z.string().regex(/^order_[A-Za-z0-9]+$/).nullable().optional(),
  amount: z.number().int(),
  currency: z.string(),
  status: z.string(),
  error_code: z.string().max(100).nullable().optional(),
});

const orderEntity = z.object({
  id: z.string().regex(/^order_[A-Za-z0-9]+$/),
  amount_paid: z.number().int().optional(),
  currency: z.string().optional(),
});

// Razorpay payloads carry many more fields; we read only what we need (non-strict on purpose).
const webhookSchema = z.object({
  event: z.string().max(100),
  payload: z
    .object({
      payment: z.object({ entity: paymentEntity }).optional(),
      order: z.object({ entity: orderEntity }).optional(),
    })
    .default({}),
});

/** The events processEvent acts on; only their payloads must match webhookSchema. */
const HANDLED_EVENTS = new Set(["payment.captured", "order.paid", "payment.failed"]);
const eventNameSchema = z.object({ event: z.string().max(100) });

const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

export async function handleRazorpayWebhook(input: WebhookInput, deps: { repo: WebhookRepo; webhookSecret: string; now: () => Date }): Promise<WebhookResult> {
  if (!verifyWebhookSignature(input.rawBody, input.signature, deps.webhookSecret)) {
    return { status: 400, body: { status: "invalid_signature" } };
  }
  if (!input.eventId || !EVENT_ID_RE.test(input.eventId)) {
    return { status: 400, body: { status: "missing_event_id" } };
  }
  let parsed: z.infer<typeof webhookSchema>;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody));
    const name = eventNameSchema.safeParse(value);
    if (!name.success) return { status: 400, body: { status: "malformed_payload" } };
    if (HANDLED_EVENTS.has(name.data.event)) {
      const result = webhookSchema.safeParse(value);
      if (!result.success) return { status: 400, body: { status: "malformed_payload" } };
      parsed = result.data;
    } else {
      // A signed event we do not act on is acknowledged whatever its payload looks like: a 400 would make
      // Razorpay retry it and eventually disable the webhook, payment.captured included.
      parsed = { event: name.data.event, payload: {} };
    }
  } catch {
    return { status: 400, body: { status: "malformed_payload" } };
  }

  const eventId = input.eventId;
  const now = deps.now();
  return deps.repo.transaction(async (tx) => {
    const inserted = await tx.insertEvent({
      provider: "razorpay",
      eventId,
      eventType: parsed.event,
      payloadSha256: sha256Hex(input.rawBody),
      receivedAt: now,
    });
    if (inserted === "duplicate") return { status: 200, body: { status: "duplicate" } };

    const outcome = await processEvent(parsed, tx, now);
    await tx.markEventProcessed(eventId, outcome, now);
    return { status: 200, body: { status: "processed", outcome } };
  });
}

async function processEvent(evt: z.infer<typeof webhookSchema>, tx: WebhookTx, now: Date): Promise<string> {
  const payment = evt.payload.payment?.entity;
  switch (evt.event) {
    case "payment.captured":
    case "order.paid": {
      const orderId = evt.payload.order?.entity.id ?? payment?.order_id ?? null;
      if (!payment || !orderId) return "missing_entities";
      if (payment.status !== "captured") return "not_captured";
      const rec = await tx.findPaymentByOrderId(orderId);
      if (!rec) return "unknown_order";
      if (payment.amount !== rec.amountPaise || payment.currency !== rec.currency) return "amount_mismatch";
      const transitioned = await tx.markPaymentCaptured(rec.id, payment.id, now);
      if (!transitioned) return "already_captured";
      await tx.fulfil(rec.id, now);
      return "captured";
    }
    case "payment.failed": {
      if (!payment?.order_id) return "missing_entities";
      const rec = await tx.findPaymentByOrderId(payment.order_id);
      if (!rec) return "unknown_order";
      if (rec.status === "captured") return "already_captured";
      await tx.markPaymentFailed(rec.id, payment.id, payment.error_code ?? null, now);
      return "failed";
    }
    default:
      return "ignored";
  }
}
