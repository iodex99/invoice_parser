/**
 * Minimal Razorpay Orders API client (REST via fetch, no SDK). TEST MODE ONLY unless the
 * business owner has authorised live payments (see loadRazorpayConfig).
 */
import type { RazorpayConfig } from "../config";

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  receipt: string | null;
  status: string;
}

export class RazorpayError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "RazorpayError";
  }
}

export async function createRazorpayOrder(
  cfg: RazorpayConfig,
  order: { amountPaise: number; receipt: string; notes: Record<string, string> },
  fetchImpl: typeof fetch = fetch,
): Promise<RazorpayOrder> {
  if (!Number.isSafeInteger(order.amountPaise) || order.amountPaise < 100) {
    throw new RazorpayError("amount must be an integer number of paise >= 100", 400);
  }
  const auth = Buffer.from(`${cfg.keyId}:${cfg.keySecret}`, "utf8").toString("base64");
  const res = await fetchImpl("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({ amount: order.amountPaise, currency: "INR", receipt: order.receipt, notes: order.notes }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    // Do not log the response body; it may echo request data.
    throw new RazorpayError(`Razorpay order creation failed with HTTP ${res.status}`, res.status);
  }
  const body = (await res.json()) as Partial<RazorpayOrder>;
  if (typeof body.id !== "string" || !body.id.startsWith("order_") || body.amount !== order.amountPaise) {
    throw new RazorpayError("unexpected Razorpay order response", 502);
  }
  return { id: body.id, amount: body.amount, currency: body.currency ?? "INR", receipt: body.receipt ?? null, status: body.status ?? "created" };
}
