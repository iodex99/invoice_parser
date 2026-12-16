/**
 * Plan kinds (recurring, one-time, free), licence terms without an end date, updates periods and the one-time setup
 * fee: what each kind of order costs and what its payment does to the subscription.
 */
import type { Firm, Plan, Subscription } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  oneTimePrice,
  quotePlanChange,
  quotePurchase,
  quoteRenewal,
  quoteSeatChange,
  quoteSetupFee,
  quoteUpdatesRenewal,
  setupFeeDue,
  subscriptionState,
} from "@/lib/billing";
import { applyPurchase, termEnd, type PurchaseIntent } from "@/lib/payments/intent";

const day = (s: string): Date => new Date(`${s}T00:00:00.000Z`);
const TODAY = "2026-12-16";

const base: Plan = {
  id: "plan_pro",
  code: "pro",
  name: "Professional",
  kind: "recurring",
  perSeatMonthlyPaise: 80_000n,
  perSeatAnnualPaise: 800_000n,
  baseFeeMonthlyPaise: 0n,
  baseFeeAnnualPaise: 0n,
  oneTimePerSeatPaise: 0n,
  oneTimeBaseFeePaise: 0n,
  setupFeePaise: 0n,
  termCount: null,
  termUnit: "month",
  updatesMonths: null,
  updatesRenewalPaise: null,
  minSeats: 1,
  maxSeats: null,
  graceDays: 15,
  active: true,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};
const oneTime: Plan = {
  ...base,
  id: "plan_once",
  code: "once",
  name: "Lifetime",
  kind: "one_time",
  perSeatMonthlyPaise: 0n,
  perSeatAnnualPaise: 0n,
  oneTimePerSeatPaise: 1_000_000n, // Rs 10,000 per seat
  oneTimeBaseFeePaise: 500_000n, // Rs 5,000 flat
  updatesMonths: 12,
  updatesRenewalPaise: 300_000n,
};
const threeYears: Plan = { ...oneTime, id: "plan_3y", code: "three", name: "Three years", termCount: 3, termUnit: "year", updatesMonths: null, updatesRenewalPaise: null };
const trial: Plan = { ...base, id: "plan_trial", code: "trial", name: "Trial", kind: "free", perSeatMonthlyPaise: 0n, perSeatAnnualPaise: 0n, termCount: 30, termUnit: "day" };

const firm: Firm = {
  id: "firm_1",
  name: "Test Firm (TEST)",
  contactEmail: "ops@example.invalid",
  contactPhone: null,
  gstin: null,
  stateCode: "27",
  billingAddress: null,
  status: "active",
  graceDaysOverride: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function sub(plan: Plan, over: Partial<Subscription> = {}): Subscription {
  return {
    id: "sub_1",
    firmId: firm.id,
    planId: plan.id,
    seats: 3,
    interval: "year",
    status: "active",
    anchorDay: 1,
    currentPeriodStart: day("2026-04-01"),
    currentPeriodEnd: day("2027-04-01"),
    pendingSeats: null,
    customPerSeatMonthlyPaise: null,
    customPerSeatAnnualPaise: null,
    customBaseFeeMonthlyPaise: null,
    customBaseFeeAnnualPaise: null,
    discountPercentBp: null,
    discountFixedPaise: null,
    customOneTimePerSeatPaise: null,
    customOneTimeBaseFeePaise: null,
    customSetupFeePaise: null,
    setupFeePaidAt: null,
    updatesUntil: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}

const apply = (s: Subscription, intent: PurchaseIntent | null) => {
  if (!intent) throw new Error("expected an order");
  return applyPurchase(subscriptionState(s), intent, TODAY, 15);
};

describe("termEnd", () => {
  it("adds days, months and years, keeping the start day clamped to the month end", () => {
    expect(termEnd("2026-12-16", { count: 30, unit: "day" })).toBe("2027-01-15");
    expect(termEnd("2026-01-31", { count: 1, unit: "month" })).toBe("2026-02-28");
    expect(termEnd("2024-02-29", { count: 1, unit: "year" })).toBe("2025-02-28");
    expect(termEnd("2026-12-16", { count: 3, unit: "year" })).toBe("2029-12-16");
  });
});

describe("first payment (pending subscription)", () => {
  it("starts a recurring plan on the payment date and adds the setup fee once", () => {
    const s = sub({ ...base, setupFeePaise: 1_500_000n }, { status: "pending", currentPeriodEnd: null });
    const fee = setupFeeDue(s, { ...base, setupFeePaise: 1_500_000n });
    expect(fee).toBe(1_500_000);
    const q = quotePurchase(firm, s, base, TODAY, "27", fee);
    expect(q.breakdown?.lines.map((l) => [l.description, l.taxablePaise])).toEqual([
      ["Invoice Parser Professional: 3 seat(s), 1 year, from the date of payment", 2_400_000],
      ["Installation and setup (one-time)", 1_500_000],
    ]);
    expect(q.intent).toMatchObject({ purpose: "purchase", kind: "recurring", setupFeePaise: 1_500_000 });
    expect(apply(s, q.intent)).toMatchObject({ status: "active", periodStart: TODAY, periodEnd: "2027-12-16", anchorDay: 16, updatesUntil: null });
  });

  it("buys a one-time licence without an end date, with 12 months of updates", () => {
    const s = sub(oneTime, { status: "pending", currentPeriodEnd: null });
    const q = quotePurchase(firm, s, oneTime, TODAY, "27");
    // 3 seats x Rs 10,000 + Rs 5,000 flat
    expect(q.breakdown?.taxablePaise).toBe(3_500_000);
    expect(q.breakdown?.lines[0]?.description).toBe(
      "Invoice Parser Lifetime: 3 seat(s), one-time licence, no end date, updates for 12 month(s), from the date of payment",
    );
    expect(apply(s, q.intent)).toMatchObject({ status: "active", periodStart: TODAY, periodEnd: null, updatesUntil: "2027-12-16" });
  });

  it("applies the firm's one-time price and discount", () => {
    const s = sub(oneTime, { customOneTimePerSeatPaise: 800_000n, discountPercentBp: 1000 });
    // (3 x 8,000 + 5,000) - 10% = 26,100
    expect(oneTimePrice(s, oneTime, 3).netPaise).toBe(2_610_000);
  });

  it("needs no payment for a free plan, unless it has a setup fee", () => {
    const s = sub(trial, { status: "pending", currentPeriodEnd: null });
    expect(quotePurchase(firm, s, trial, TODAY, "27").intent).toBeNull();
    const q = quotePurchase(firm, s, trial, TODAY, "27", 200_000);
    expect(q.breakdown?.lines).toEqual([expect.objectContaining({ description: "Installation and setup (one-time)", taxablePaise: 200_000 })]);
    expect(apply(s, q.intent)).toMatchObject({ status: "active", periodEnd: "2027-01-15" });
  });

  it("refuses the other orders while the first payment is outstanding", () => {
    const s = sub(base, { status: "pending", currentPeriodEnd: null });
    expect(quoteRenewal(firm, s, base, TODAY, "27").intent).toBeNull();
    expect(quoteSeatChange(firm, s, base, 5, TODAY, "27").intent).toBeNull();
    expect(quotePlanChange(firm, s, base, oneTime, 3, "year", TODAY, "27").intent).toBeNull();
  });
});

describe("renewals by plan kind", () => {
  it("has nothing to renew on a licence without an end date or on a free plan", () => {
    expect(quoteRenewal(firm, sub(oneTime, { currentPeriodEnd: null }), oneTime, TODAY, "27").intent).toBeNull();
    expect(quoteRenewal(firm, sub(trial), trial, TODAY, "27").intent).toBeNull();
  });

  it("sells a fixed-term one-time plan again for another term, from the current end", () => {
    const s = sub(threeYears, { currentPeriodStart: day("2024-01-10"), currentPeriodEnd: day("2027-01-10"), anchorDay: 10 });
    const q = quoteRenewal(firm, s, threeYears, TODAY, "27");
    expect(q.breakdown?.lines[0]).toMatchObject({ description: "Invoice Parser Three years: 3 seat(s), 3 years renewal from 10-01-2027", taxablePaise: 3_500_000 });
    expect(apply(s, q.intent)).toMatchObject({ periodStart: "2024-01-10", periodEnd: "2030-01-10" });
  });
});

describe("updates renewal", () => {
  it("extends from the current updates end, or from today once it has passed", () => {
    const current = sub(oneTime, { currentPeriodEnd: null, updatesUntil: day("2027-03-01") });
    const q = quoteUpdatesRenewal(firm, current, oneTime, TODAY, "27");
    expect(q.breakdown?.lines[0]).toMatchObject({ description: "Invoice Parser Lifetime: updates for 12 month(s), 01-03-2027 to 01-03-2028", taxablePaise: 300_000 });
    expect(apply(current, q.intent).updatesUntil).toBe("2028-03-01");
    const lapsed = sub(oneTime, { currentPeriodEnd: null, updatesUntil: day("2026-06-01") });
    expect(apply(lapsed, quoteUpdatesRenewal(firm, lapsed, oneTime, TODAY, "27").intent).updatesUntil).toBe("2027-12-16");
  });

  it("is not sold on other plans, nor when every update is included or no price is set", () => {
    expect(quoteUpdatesRenewal(firm, sub(base), base, TODAY, "27").intent).toBeNull();
    expect(quoteUpdatesRenewal(firm, sub(threeYears), threeYears, TODAY, "27").intent).toBeNull();
    const unsold = { ...oneTime, updatesRenewalPaise: null };
    expect(quoteUpdatesRenewal(firm, sub(unsold), unsold, TODAY, "27").intent).toBeNull();
  });
});

describe("seats and plan changes", () => {
  it("charges the one-time price of the extra seats, without proration", () => {
    const s = sub(oneTime, { currentPeriodEnd: null });
    const q = quoteSeatChange(firm, s, oneTime, 5, TODAY, "27");
    expect(q.breakdown?.lines[0]).toMatchObject({ description: "Invoice Parser Lifetime: +2 seat(s), one-time", taxablePaise: 2_000_000 });
    expect(quoteSeatChange(firm, s, oneTime, 2, TODAY, "27").intent).toBeNull();
    expect(quoteSeatChange(firm, sub(trial), trial, 5, TODAY, "27").noPayment?.reason).toBe("free_plan");
  });

  it("starts a one-time plan on the payment date when moving from a recurring plan, with no automatic credit", () => {
    const s = sub(base);
    const q = quotePlanChange(firm, s, base, oneTime, 3, "year", TODAY, "27");
    expect(q.breakdown?.lines).toHaveLength(1);
    expect(q.explanation.join(" ")).toContain("No credit for the unused part of Professional");
    expect(apply(s, q.intent)).toMatchObject({ planId: "plan_once", periodStart: TODAY, periodEnd: null, updatesUntil: "2027-12-16" });
  });

  it("starts a recurring term today when moving from a one-time plan", () => {
    const s = sub(oneTime, { currentPeriodEnd: null, updatesUntil: day("2027-01-01") });
    const q = quotePlanChange(firm, s, oneTime, base, 3, "month", TODAY, "27");
    expect(apply(s, q.intent)).toMatchObject({ planId: "plan_pro", periodStart: TODAY, periodEnd: "2027-01-16", updatesUntil: null });
  });

  it("moves to a free plan without payment", () => {
    expect(quotePlanChange(firm, sub(base), base, trial, 3, "year", TODAY, "27").noPayment?.reason).toBe("free_plan");
  });
});

describe("setup fee", () => {
  it("is the firm's own fee when set (0 waives it), and none once paid", () => {
    const withFee = { ...base, setupFeePaise: 1_000_000n };
    expect(setupFeeDue(sub(withFee), withFee)).toBe(1_000_000);
    expect(setupFeeDue(sub(withFee, { customSetupFeePaise: 0n }), withFee)).toBe(0);
    expect(setupFeeDue(sub(withFee, { customSetupFeePaise: 250_000n }), withFee)).toBe(250_000);
    expect(setupFeeDue(sub(withFee, { setupFeePaidAt: new Date() }), withFee)).toBe(0);
  });

  it("can be paid on its own, which does not change the plan", () => {
    const s = sub(base);
    const q = quoteSetupFee(firm, s, base, "27", 1_000_000);
    expect(q.breakdown?.totalPaise).toBe(1_180_000);
    expect(apply(s, q.intent)).toEqual(subscriptionState(s));
    expect(quoteSetupFee(firm, s, base, "27", 0).intent).toBeNull();
  });

  it("is added to a renewal once", () => {
    const q = quoteRenewal(firm, sub(base), base, TODAY, "27", 500_000);
    expect(q.breakdown?.lines.map((l) => l.description)).toContain("Installation and setup (one-time)");
    expect(q.intent?.setupFeePaise).toBe(500_000);
  });
});
