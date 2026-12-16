/** The middleware's same-origin check on unsafe requests (CSRF), including forms posted before hydration. */
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { middleware } from "@/middleware";

function post(headers: Record<string, string>, path = "/login"): number {
  return middleware(new NextRequest(`http://localhost:3000${path}`, { method: "POST", headers })).status;
}

describe("same-origin check on unsafe requests", () => {
  it("accepts our own origin and refuses another", () => {
    expect(post({ origin: "http://localhost:3000" })).not.toBe(403);
    expect(post({ origin: "https://evil.example" })).toBe(403);
  });

  it("accepts a same-origin form posted before hydration (Origin: null under no-referrer)", () => {
    expect(post({ origin: "null", "sec-fetch-site": "same-origin" })).not.toBe(403);
  });

  it("refuses an opaque or unknown origin that the browser does not mark same-origin", () => {
    expect(post({ origin: "null", "sec-fetch-site": "cross-site" })).toBe(403);
    expect(post({ origin: "null" })).toBe(403);
    expect(post({})).toBe(403);
    expect(post({ "sec-fetch-site": "same-site" })).toBe(403);
  });

  it("leaves the public licensing API and webhooks to their own checks", () => {
    expect(post({ origin: "https://evil.example" }, "/api/v1/licenses/activate")).not.toBe(403);
    expect(post({}, "/api/webhooks/razorpay")).not.toBe(403);
  });
});
