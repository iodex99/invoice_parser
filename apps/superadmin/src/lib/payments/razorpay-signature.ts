/**
 * Razorpay signature checks. All comparisons are constant-time over equal-length buffers.
 *  - Checkout:  HMAC-SHA256(key_secret, "<order_id>|<payment_id>") as hex
 *  - Webhook:   HMAC-SHA256(webhook_secret, <raw request body bytes>) as hex, in X-Razorpay-Signature
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export function hmacSha256Hex(secret: string, data: string | Uint8Array): string {
  return createHmac("sha256", secret).update(data).digest("hex");
}

/** Constant-time comparison of two hex strings; false on any shape mismatch. */
export function timingSafeHexEqual(expectedHex: string, actualHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(actualHex) || actualHex.length !== expectedHex.length) return false;
  const a = Buffer.from(expectedHex.toLowerCase(), "hex");
  const b = Buffer.from(actualHex.toLowerCase(), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyCheckoutSignature(
  p: { orderId: string; paymentId: string; signature: string },
  keySecret: string,
): boolean {
  if (!keySecret) return false;
  return timingSafeHexEqual(hmacSha256Hex(keySecret, `${p.orderId}|${p.paymentId}`), p.signature);
}

/** Verifies X-Razorpay-Signature over the RAW body bytes (never over re-serialised JSON). */
export function verifyWebhookSignature(rawBody: Uint8Array, signature: string | null, webhookSecret: string): boolean {
  if (!signature || !webhookSecret) return false;
  return timingSafeHexEqual(hmacSha256Hex(webhookSecret, rawBody), signature.trim());
}
