/**
 * Quote text and terms: dates shown in DD-MM-YYYY, the renewal quote agrees with what applyPurchase does when the
 * payment is captured, and a seat increase over a scheduled decrease says that it cancels it.
 */
import type { Firm, Plan, Subscription } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { graceDaysFor, quotePlanChange, quoteRenewal, quoteSeatChange, subscriptionState } from "@/lib/billing";
import { applyPurchase } from "@/lib/payments/intent";

const day = (s: string): Date => new Date(`${s}T00:00:00.000Z`); // @db.Date as Prisma returns it

const plan: Plan = {
  id: "plan_pro",
  code: "pro",
  name: "Professional",
  perSeatMonthlyPaise: 79_900n,
  perSeatAnnualPaise: 799_000n,
  baseFeeMonthlyPaise: 0n,
  baseFeeAnnualPaise: 0n,
  minSeats: 1,
  maxSeats: null,
  graceDays: 15,
  kind: "recurring",
  oneTimePerSeatPaise: 0n,
  oneTimeBaseFeePaise: 0n,
  setupFeePaise: 0n,
  termCount: null,
  termUnit: "month",
  updatesMonths: null,
  updatesRenewalPaise: null,
  active: true,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};
const bigPlan: Plan = { ...plan, id: "plan_ent", code: "ent", name: "Enterprise", perSeatMonthlyPaise: 119_900n, perSeatAnnualPaise: 1_199_000n };

const firm: Firm = {
  id: "firm_1",
  name: "Test Firm (TEST)",
  contactEmail: "ops@example.invalid",
  contactPhone: null,
  gstin: null,
  stateCode: "24",
  billingAddress: null,
  status: "active",
  graceDaysOverride: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function sub(over: Partial<Subscription> = {}): Subscription {
  return {
    id: "sub_1",
    firmId: firm.id,
    planId: plan.id,
    seats: 10,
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

const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/;

function allText(q: { explanation: string[]; breakdown: { lines: { description: string }[] } | null }): string[] {
  return [...q.explanation, ...(q.breakdown?.lines.map((l) => l.description) ?? [])];
}

describe("quoteRenewal", () => {
  it("extends from the current term end, with dates in DD-MM-YYYY", () => {
    const q = quoteRenewal(firm, sub(), plan, "2026-12-08", "27");
    expect(q.breakdown?.lines[0]?.description).toBe("Invoice Parser Professional: 10 seat(s), 1 year renewal from 01-04-2027");
    expect(q.explanation[0]).toContain("from 01-04-2027 to 01-04-2028 (exclusive)");
    expect(q.explanation[0]).toContain("on or after 16-04-2027");
    for (const t of allText(q)) expect(t).not.toMatch(ISO_DATE);
  });

  it("for a subscription past its grace window, quotes a new term from the payment date, as applyPurchase applies it", () => {
    const lapsed = sub({ interval: "month", status: "suspended", anchorDay: 20, currentPeriodStart: day("2026-09-20"), currentPeriodEnd: day("2026-10-20"), seats: 3 });
    const today = "2026-12-08";
    const q = quoteRenewal(firm, lapsed, plan, today, "27");
    const line = q.breakdown?.lines[0]?.description ?? "";
    expect(line).toBe("Invoice Parser Professional: 3 seat(s), 1 month, new term from the date of payment");
    expect(line).not.toContain("20-10-2026");
    expect(q.explanation[0]).toContain("ended on 20-10-2026");
    expect(q.explanation[0]).toContain("if paid today, 08-12-2026 to 08-01-2027");
    const applied = applyPurchase(subscriptionState(lapsed), q.intent!, today, graceDaysFor(firm, plan));
    expect(applied).toMatchObject({ periodStart: "2026-12-08", periodEnd: "2027-01-08", anchorDay: 8, status: "active" });
  });

  it("within the grace window (even when suspended) continues the old term, as applyPurchase does", () => {
    const s = sub({ interval: "month", status: "suspended", anchorDay: 1, currentPeriodStart: day("2026-11-01"), currentPeriodEnd: day("2026-12-01"), seats: 2 });
    const q = quoteRenewal(firm, s, plan, "2026-12-08", "27");
    expect(q.breakdown?.lines[0]?.description).toContain("1 month renewal from 01-12-2026");
    expect(q.explanation[0]).toContain("from 01-12-2026 to 01-01-2027");
    const applied = applyPurchase(subscriptionState(s), q.intent!, "2026-12-08", graceDaysFor(firm, plan));
    expect(applied).toMatchObject({ periodStart: "2026-11-01", periodEnd: "2027-01-01" });
  });

  it("uses the firm's grace override", () => {
    const s = sub({ interval: "month", anchorDay: 1, currentPeriodStart: day("2026-11-01"), currentPeriodEnd: day("2026-12-01") });
    expect(quoteRenewal(firm, s, plan, "2026-12-20", "27").breakdown?.lines[0]?.description).toContain("new term");
    expect(quoteRenewal({ ...firm, graceDaysOverride: 30 }, s, plan, "2026-12-20", "27").breakdown?.lines[0]?.description).toContain("renewal from 01-12-2026");
  });

  it("prices a scheduled decrease and says so", () => {
    const q = quoteRenewal(firm, sub({ pendingSeats: 7 }), plan, "2026-12-08", "27");
    expect(q.intent?.seats).toBe(7);
    expect(q.explanation.join(" ")).toContain("scheduled decrease from 10 seat(s)");
  });
});

describe("quoteSeatChange", () => {
  it("shows the billing period and proration dates in DD-MM-YYYY", () => {
    const q = quoteSeatChange(firm, sub(), plan, 12, "2026-12-08", "27");
    expect(q.explanation.join(" ")).toContain("Billing period 01-04-2026 to 01-04-2027 (exclusive)");
    expect(q.explanation.join(" ")).toContain("from 08-12-2026");
    expect(q.breakdown?.lines[0]?.description).toMatch(/\(08-12-2026 to 01-04-2027\)$/);
    for (const t of allText(q)) expect(t).not.toMatch(ISO_DATE);
  });

  it("a seat increase over a scheduled decrease cancels it, and the next renewal is quoted at the new count", () => {
    const s = sub({ seats: 25, pendingSeats: 22 });
    const q = quoteSeatChange(firm, s, plan, 28, "2026-12-08", "27");
    expect(q.explanation.join(" ")).toContain("Cancels the decrease to 22 seat(s)");
    expect(q.explanation.join(" ")).toContain("Next renewal at 28 seat(s)");
    const after = applyPurchase(subscriptionState(s), q.intent!, "2026-12-08", 15);
    expect(after).toMatchObject({ seats: 28, pendingSeats: null });
    // The renewal quoted after the increase is at the seats just bought, not the cancelled decrease.
    const renewed = quoteRenewal(firm, sub({ seats: after.seats, pendingSeats: after.pendingSeats }), plan, "2026-12-08", "27");
    expect(renewed.intent?.seats).toBe(28);
  });
});

describe("quotePlanChange", () => {
  it("shows a new term in DD-MM-YYYY when the interval changes", () => {
    const s = sub({ interval: "month", anchorDay: 1, currentPeriodStart: day("2026-12-01"), currentPeriodEnd: day("2027-01-01") });
    const q = quotePlanChange(firm, s, plan, bigPlan, 10, "year", "2026-12-08", "27");
    expect(q.explanation.join(" ")).toContain("new year term 08-12-2026 to 08-12-2027, exclusive");
    expect(q.breakdown?.lines[0]?.description).toContain("year from 08-12-2026");
    for (const t of allText(q)) expect(t).not.toMatch(ISO_DATE);
  });
});
