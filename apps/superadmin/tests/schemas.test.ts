import { describe, expect, it } from "vitest";
import { parseJsonBody } from "@/lib/http";
import { activateRequestSchema, checkoutVerifySchema, manifestQuerySchema, refreshRequestSchema } from "@/lib/schemas";

const activate = { license_key: "ABCD-EFGH-JKMN-PQRS", installation_id: "inst_abc123", app_version: "0.1.0" };
const refresh = { license_id: "lic_abc", installation_id: "inst_abc123", app_version: "0.1.0", seats_in_use: 3 };

function req(body: unknown, headers: Record<string, string> = { "content-type": "application/json" }): Request {
  return new Request("https://cp.example/api/v1/licenses/activate", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

describe("strict request schemas", () => {
  it("accept exactly the protocol fields", () => {
    expect(activateRequestSchema.safeParse(activate).success).toBe(true);
    expect(refreshRequestSchema.safeParse(refresh).success).toBe(true);
    expect(manifestQuerySchema.safeParse({ channel: "stable", current: "0.1.0" }).success).toBe(true);
    expect(manifestQuerySchema.safeParse({ channel: "stable" }).success).toBe(true);
  });

  it("reject unknown fields (privacy allow-list)", () => {
    const a = activateRequestSchema.safeParse({ ...activate, hostname: "FIRM-SERVER" });
    expect(a.success).toBe(false);
    expect(a.error?.issues[0]?.code).toBe("unrecognized_keys");
    expect(refreshRequestSchema.safeParse({ ...refresh, invoices_processed: 1200 }).success).toBe(false);
    expect(manifestQuerySchema.safeParse({ channel: "stable", firm: "x" }).success).toBe(false);
    expect(checkoutVerifySchema.safeParse({ pay_token: "a".repeat(43), razorpay_order_id: "order_X", razorpay_payment_id: "pay_Y", razorpay_signature: "0".repeat(64), card: "4111" }).success).toBe(false);
  });

  it("reject malformed values", () => {
    expect(activateRequestSchema.safeParse({ ...activate, license_key: "ABCD-EFGH" }).success).toBe(false);
    expect(activateRequestSchema.safeParse({ ...activate, installation_id: "abc" }).success).toBe(false);
    expect(activateRequestSchema.safeParse({ ...activate, app_version: "1.0" }).success).toBe(false);
    expect(refreshRequestSchema.safeParse({ ...refresh, seats_in_use: -1 }).success).toBe(false);
    expect(refreshRequestSchema.safeParse({ ...refresh, seats_in_use: 2.5 }).success).toBe(false);
    expect(refreshRequestSchema.safeParse({ ...refresh, seats_in_use: "3" }).success).toBe(false);
    const { seats_in_use: _omit, ...missing } = refresh;
    expect(refreshRequestSchema.safeParse(missing).success).toBe(false);
    expect(manifestQuerySchema.safeParse({ channel: "nightly" }).success).toBe(false);
  });
});

describe("parseJsonBody", () => {
  it("returns 400 with the unknown field names but not their values", async () => {
    const r = await parseJsonBody(req({ ...activate, client_gstin: "27AAPFU0939F1ZV" }), activateRequestSchema);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.response.status).toBe(400);
    const body = await r.response.text();
    expect(body).toContain("client_gstin");
    expect(body).not.toContain("27AAPFU0939F1ZV");
  });

  it("rejects non-JSON content types, invalid JSON and oversized bodies", async () => {
    const wrongType = await parseJsonBody(req(activate, { "content-type": "text/plain" }), activateRequestSchema);
    expect(wrongType.ok ? 200 : wrongType.response.status).toBe(400);
    const invalid = await parseJsonBody(req("{not json"), activateRequestSchema);
    expect(invalid.ok ? 200 : invalid.response.status).toBe(400);
    const big = await parseJsonBody(req({ ...activate, pad: "x".repeat(10_000) }), activateRequestSchema);
    expect(big.ok ? 200 : big.response.status).toBe(413);
  });

  it("accepts a valid body", async () => {
    const r = await parseJsonBody(req(activate), activateRequestSchema);
    expect(r.ok && r.data).toEqual(activate);
  });
});
