import { describe, expect, it, vi } from "vitest";
import { ConfigError, assertPaymentMode, loadRazorpayConfig } from "@/lib/config";
import { createRazorpayOrder } from "@/lib/payments/razorpay-client";
import { hmacSha256Hex, timingSafeHexEqual, verifyCheckoutSignature, verifyWebhookSignature } from "@/lib/payments/razorpay-signature";

const SECRET = "test_webhook_secret_placeholder";
const body = Buffer.from('{"event":"payment.captured","payload":{"payment":{"entity":{"id":"pay_A","amount":100}}}}', "utf8");

describe("webhook signature", () => {
  it("accepts a valid signature over the raw bytes", () => {
    expect(verifyWebhookSignature(body, hmacSha256Hex(SECRET, body), SECRET)).toBe(true);
  });

  it("rejects a tampered body", () => {
    const sig = hmacSha256Hex(SECRET, body);
    const tampered = Buffer.from(body.toString("utf8").replace('"amount":100', '"amount":1'), "utf8");
    expect(verifyWebhookSignature(tampered, sig, SECRET)).toBe(false);
  });

  it("rejects a re-serialised body (whitespace differs)", () => {
    const sig = hmacSha256Hex(SECRET, body);
    const reserialised = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 1), "utf8");
    expect(verifyWebhookSignature(reserialised, sig, SECRET)).toBe(false);
  });

  it("rejects the wrong secret, a missing/empty signature and malformed hex", () => {
    expect(verifyWebhookSignature(body, hmacSha256Hex("other_secret", body), SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, null, SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, "", SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, hmacSha256Hex(SECRET, body), "")).toBe(false);
    expect(verifyWebhookSignature(body, "zz".repeat(32), SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, hmacSha256Hex(SECRET, body).slice(0, 62), SECRET)).toBe(false);
  });

  it("compares hex case-insensitively in constant time", () => {
    expect(timingSafeHexEqual("abcdef", "ABCDEF")).toBe(true);
    expect(timingSafeHexEqual("abcdef", "abcdee")).toBe(false);
  });
});

describe("checkout signature", () => {
  it("verifies HMAC(order_id|payment_id)", () => {
    const sig = hmacSha256Hex("key_secret", "order_ABC|pay_DEF");
    expect(verifyCheckoutSignature({ orderId: "order_ABC", paymentId: "pay_DEF", signature: sig }, "key_secret")).toBe(true);
    expect(verifyCheckoutSignature({ orderId: "order_ABC", paymentId: "pay_XXX", signature: sig }, "key_secret")).toBe(false);
    expect(verifyCheckoutSignature({ orderId: "order_ABC", paymentId: "pay_DEF", signature: sig }, "wrong")).toBe(false);
  });
});

describe("test-mode guard", () => {
  const base = { RAZORPAY_KEY_SECRET: "s", RAZORPAY_WEBHOOK_SECRET: "w" };
  it("allows test keys", () => {
    expect(loadRazorpayConfig({ ...base, RAZORPAY_KEY_ID: "rzp_test_abc" }).mode).toBe("test");
  });
  it("refuses live keys unless ALLOW_LIVE_PAYMENTS=true", () => {
    expect(() => assertPaymentMode({ RAZORPAY_KEY_ID: "rzp_live_abc" })).toThrow(ConfigError);
    expect(() => loadRazorpayConfig({ ...base, RAZORPAY_KEY_ID: "rzp_live_abc", ALLOW_LIVE_PAYMENTS: "1" })).toThrow(/LIVE/);
    expect(loadRazorpayConfig({ ...base, RAZORPAY_KEY_ID: "rzp_live_abc", ALLOW_LIVE_PAYMENTS: "true" }).mode).toBe("live");
  });
  it("refuses keys of unknown shape", () => {
    expect(() => loadRazorpayConfig({ ...base, RAZORPAY_KEY_ID: "abc" })).toThrow();
  });
});

describe("order creation", () => {
  it("posts to the Orders API with basic auth and integer paise", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "order_T1", amount: 35_364, currency: "INR", receipt: "r1", status: "created" }), { status: 200 }));
    const order = await createRazorpayOrder(
      { keyId: "rzp_test_k", keySecret: "sec", webhookSecret: "w", mode: "test" },
      { amountPaise: 35_364, receipt: "r1", notes: { firm_id: "f1" } },
      fetchMock as unknown as typeof fetch,
    );
    expect(order.id).toBe("order_T1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.razorpay.com/v1/orders");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("rzp_test_k:sec").toString("base64")}`);
    expect(JSON.parse(init.body as string)).toEqual({ amount: 35_364, currency: "INR", receipt: "r1", notes: { firm_id: "f1" } });
  });

  it("rejects non-integer amounts and API errors", async () => {
    const cfg = { keyId: "rzp_test_k", keySecret: "sec", webhookSecret: "w", mode: "test" as const };
    await expect(createRazorpayOrder(cfg, { amountPaise: 100.5, receipt: "r", notes: {} })).rejects.toThrow();
    const failing = vi.fn(async () => new Response("{}", { status: 401 }));
    await expect(createRazorpayOrder(cfg, { amountPaise: 1000, receipt: "r", notes: {} }, failing as unknown as typeof fetch)).rejects.toThrow(/401/);
  });
});
