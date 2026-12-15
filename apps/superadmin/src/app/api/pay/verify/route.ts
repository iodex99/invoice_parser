/**
 * Razorpay Checkout success callback from our /pay page. Verifies the checkout signature and marks
 * the payment "authorized". Fulfilment (subscription extension + invoice) happens only on the
 * signed payment.captured / order.paid webhook.
 */
import { rateLimited } from "@/lib/api-guard";
import { loadRazorpayConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { apiError, json, parseJsonBody } from "@/lib/http";
import { sha256Hex } from "@/lib/license-key";
import { verifyCheckoutSignature } from "@/lib/payments/razorpay-signature";
import { limiters } from "@/lib/rate-limit";
import { checkoutVerifySchema } from "@/lib/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const limited = rateLimited(req, limiters.checkout);
  if (limited) return limited;
  const parsed = await parseJsonBody(req, checkoutVerifySchema);
  if (!parsed.ok) return parsed.response;
  let cfg;
  try {
    cfg = loadRazorpayConfig();
  } catch {
    return apiError(503, "unavailable");
  }
  const b = parsed.data;
  const payment = await prisma.payment.findUnique({ where: { payTokenHash: sha256Hex(b.pay_token) } });
  if (!payment || payment.razorpayOrderId !== b.razorpay_order_id) return apiError(404, "not_found");
  const valid = verifyCheckoutSignature(
    { orderId: payment.razorpayOrderId, paymentId: b.razorpay_payment_id, signature: b.razorpay_signature },
    cfg.keySecret,
  );
  if (!valid) return apiError(400, "invalid_signature");
  await prisma.payment.updateMany({
    where: { id: payment.id, status: { in: ["created", "failed"] } },
    data: { status: "authorized", razorpayPaymentId: b.razorpay_payment_id, authorizedAt: new Date() },
  });
  return json({ status: "verified" });
}
