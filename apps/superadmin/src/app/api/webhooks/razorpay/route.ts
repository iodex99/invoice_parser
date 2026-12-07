import { loadRazorpayConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { apiError, json, readBodyBytes } from "@/lib/http";
import { PrismaWebhookRepo } from "@/lib/payments/prisma-webhook-repo";
import { handleRazorpayWebhook } from "@/lib/payments/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  let cfg;
  try {
    cfg = loadRazorpayConfig();
  } catch {
    return apiError(503, "unavailable");
  }
  // The signature is over the exact raw bytes, so read them before any parsing.
  const raw = await readBodyBytes(req, 256 * 1024);
  if (raw === null) return apiError(413, "payload_too_large");
  const result = await handleRazorpayWebhook(
    { rawBody: raw, signature: req.headers.get("x-razorpay-signature"), eventId: req.headers.get("x-razorpay-event-id") },
    { repo: new PrismaWebhookRepo(prisma), webhookSecret: cfg.webhookSecret, now: () => new Date() },
  );
  return json(result.body, result.status);
}
