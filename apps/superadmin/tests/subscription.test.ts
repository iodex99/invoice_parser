import { describe, expect, it } from "vitest";
import { applyPurchase, billingPeriodOn, type SubscriptionState } from "@/lib/payments/intent";

const sub: SubscriptionState = {
  planId: "plan_basic",
  seats: 3,
  interval: "month",
  status: "past_due",
  anchorDay: 31,
  periodStart: "2026-01-31",
  periodEnd: "2026-02-28",
  pendingSeats: 2,
};

describe("applyPurchase", () => {
  it("extends a renewal from the current end without anchor drift", () => {
    const next = applyPurchase(sub, { purpose: "renewal", planId: "plan_basic", planCode: "basic", seats: 2, interval: "month" }, "2026-02-20", 15);
    expect(next).toMatchObject({ periodStart: "2026-01-31", periodEnd: "2026-03-31", seats: 2, status: "active", pendingSeats: null });
  });

  it("continues from the old end inside the grace window", () => {
    const next = applyPurchase(sub, { purpose: "renewal", planId: "plan_basic", planCode: "basic", seats: 3, interval: "month" }, "2026-03-10", 15);
    expect(next.periodEnd).toBe("2026-03-31");
  });

  it("starts a fresh term after the grace window", () => {
    const next = applyPurchase(sub, { purpose: "renewal", planId: "plan_basic", planCode: "basic", seats: 3, interval: "year" }, "2026-06-15", 15);
    expect(next).toMatchObject({ periodStart: "2026-06-15", periodEnd: "2027-06-15", anchorDay: 15, interval: "year" });
  });

  it("applies seat increases and plan changes", () => {
    expect(applyPurchase(sub, { purpose: "seat_increase", planId: "plan_basic", planCode: "basic", seats: 6, interval: "month" }, "2026-02-10", 15).seats).toBe(6);
    const changed = applyPurchase(
      sub,
      { purpose: "plan_change", planId: "plan_pro", planCode: "pro", seats: 4, interval: "year", newPeriod: { start: "2026-02-10", end: "2027-02-10" } },
      "2026-02-10",
      15,
    );
    expect(changed).toMatchObject({ planId: "plan_pro", seats: 4, interval: "year", periodStart: "2026-02-10", periodEnd: "2027-02-10", anchorDay: 10 });
  });
});

describe("billingPeriodOn", () => {
  it("finds the one-interval billing period within a multi-period paid term", () => {
    const term = { periodStart: "2026-01-31", periodEnd: "2026-04-30", interval: "month" as const, anchorDay: 31 };
    expect(billingPeriodOn(term, "2026-01-31")).toEqual({ start: "2026-01-31", end: "2026-02-28" });
    expect(billingPeriodOn(term, "2026-03-15")).toEqual({ start: "2026-02-28", end: "2026-03-31" });
    expect(billingPeriodOn(term, "2026-04-29")).toEqual({ start: "2026-03-31", end: "2026-04-30" });
    expect(billingPeriodOn(term, "2026-04-30")).toBeNull();
    expect(billingPeriodOn(term, "2026-01-30")).toBeNull();
  });
});
