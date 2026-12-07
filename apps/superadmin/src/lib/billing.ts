/**
 * Bridge between database rows and @invoice-parser/billing-engine: builds pricing inputs, quotes
 * renewals / seat changes / plan changes, and produces GST invoice breakdowns.
 */
import {
  computeGstInvoice,
  formatInr,
  periodPrice,
  proratePlanChange,
  prorateSeatChange,
  type Discount,
  type InvoiceBreakdown,
  type IstDate,
  type Plan as EnginePlan,
  type PricingInput,
} from "@invoice-parser/billing-engine";
import type { Firm, Plan, Subscription } from "@prisma/client";
import { paise, paiseOrUndefined } from "./db";
import { dbDateToIst } from "./ist";
import { billingPeriodOn, type PurchaseIntent, type SubscriptionState } from "./payments/intent";

export function enginePlan(p: Plan): EnginePlan {
  return {
    code: p.code,
    name: p.name,
    perSeatMonthlyPaise: paise(p.perSeatMonthlyPaise),
    perSeatAnnualPaise: paise(p.perSeatAnnualPaise),
    baseFeeMonthlyPaise: paise(p.baseFeeMonthlyPaise),
    baseFeeAnnualPaise: paise(p.baseFeeAnnualPaise),
    minSeats: p.minSeats,
    ...(p.maxSeats !== null ? { maxSeats: p.maxSeats } : {}),
  };
}

export function subscriptionDiscount(s: Subscription): Discount | undefined {
  if (s.discountPercentBp !== null) return { type: "percent", basisPoints: s.discountPercentBp };
  if (s.discountFixedPaise !== null) return { type: "fixed", paise: paise(s.discountFixedPaise) };
  return undefined;
}

export function pricingFor(sub: Subscription, plan: Plan, overrides: { seats?: number; interval?: "month" | "year" } = {}): PricingInput {
  const override = {
    perSeatMonthlyPaise: paiseOrUndefined(sub.customPerSeatMonthlyPaise),
    perSeatAnnualPaise: paiseOrUndefined(sub.customPerSeatAnnualPaise),
    baseFeeMonthlyPaise: paiseOrUndefined(sub.customBaseFeeMonthlyPaise),
    baseFeeAnnualPaise: paiseOrUndefined(sub.customBaseFeeAnnualPaise),
  };
  // A custom price is negotiated for the firm's current plan only.
  const samePlan = plan.id === sub.planId;
  return {
    plan: enginePlan(plan),
    interval: overrides.interval ?? sub.interval,
    seats: overrides.seats ?? sub.seats,
    override: samePlan ? override : undefined,
    discount: subscriptionDiscount(sub),
  };
}

export function subscriptionState(s: Subscription): SubscriptionState {
  return {
    planId: s.planId,
    seats: s.seats,
    interval: s.interval,
    status: s.status,
    anchorDay: s.anchorDay,
    periodStart: dbDateToIst(s.currentPeriodStart),
    periodEnd: dbDateToIst(s.currentPeriodEnd),
    pendingSeats: s.pendingSeats,
  };
}

export interface Quote {
  intent: PurchaseIntent | null;
  breakdown: InvoiceBreakdown | null;
  /** Human-readable explanation lines for the admin UI. */
  explanation: string[];
  /** For seat decreases / net-credit plan changes: nothing to pay; applied without an order. */
  noPayment?: { reason: string };
}

function gst(lines: { description: string; taxablePaise: number }[], firm: Firm, supplierStateCode: string): InvoiceBreakdown {
  return computeGstInvoice(lines, { supplierStateCode, customerStateCode: firm.stateCode });
}

export function quoteRenewal(firm: Firm, sub: Subscription, plan: Plan, supplierStateCode: string): Quote {
  const seats = sub.pendingSeats ?? sub.seats;
  const price = periodPrice(pricingFor(sub, plan, { seats }));
  const line = `Invoice Parser ${plan.name}: ${seats} seat(s), 1 ${sub.interval} renewal from ${dbDateToIst(sub.currentPeriodEnd)}`;
  return {
    intent: { purpose: "renewal", planId: plan.id, planCode: plan.code, seats, interval: sub.interval },
    breakdown: gst([{ description: line, taxablePaise: price.netPaise }], firm, supplierStateCode),
    explanation: [
      `Gross ${formatInr(price.grossPaise)} - discount ${formatInr(price.discountPaise)} = taxable ${formatInr(price.netPaise)}`,
    ],
  };
}

export function quoteSeatChange(firm: Firm, sub: Subscription, plan: Plan, toSeats: number, today: IstDate, supplierStateCode: string): Quote {
  const state = subscriptionState(sub);
  const period = billingPeriodOn(state, today);
  if (!period) return { intent: null, breakdown: null, explanation: ["Subscription is not in a paid term today; renew first."] };
  const r = prorateSeatChange({ pricing: pricingFor(sub, plan), toSeats, period, effectiveDate: today });
  const explanation = [
    `Billing period ${period.start} to ${period.end} (exclusive): ${r.remainingDays} of ${r.totalDays} days remaining from ${today}.`,
    `Next renewal at ${toSeats} seat(s): ${formatInr(r.nextRenewalNetPaise)} + GST.`,
  ];
  if (r.kind === "none") return { intent: null, breakdown: null, explanation: ["No change in seats.", ...explanation] };
  if (r.kind === "decrease") {
    return { intent: null, breakdown: null, explanation: [`Decrease to ${toSeats} seat(s) takes effect at the next renewal; no refund.`, ...explanation], noPayment: { reason: "seat_decrease" } };
  }
  const line = `Invoice Parser ${plan.name}: +${toSeats - sub.seats} seat(s), prorated ${r.remainingDays}/${r.totalDays} days (${today} to ${period.end})`;
  return {
    intent: { purpose: "seat_increase", planId: plan.id, planCode: plan.code, seats: toSeats, interval: sub.interval },
    breakdown: gst([{ description: line, taxablePaise: r.amountPaise }], firm, supplierStateCode),
    explanation: [`Prorated charge ${formatInr(r.amountPaise)} + GST.`, ...explanation],
  };
}

export function quotePlanChange(
  firm: Firm,
  sub: Subscription,
  currentPlan: Plan,
  newPlan: Plan,
  seats: number,
  interval: "month" | "year",
  today: IstDate,
  supplierStateCode: string,
): Quote {
  const state = subscriptionState(sub);
  const period = billingPeriodOn(state, today);
  if (!period) return { intent: null, breakdown: null, explanation: ["Subscription is not in a paid term today; renew first."] };
  const r = proratePlanChange({
    from: pricingFor(sub, currentPlan),
    to: pricingFor(sub, newPlan, { seats, interval }),
    period,
    effectiveDate: today,
  });
  const explanation = [
    `Credit for unused ${currentPlan.name}: ${formatInr(r.creditPaise)} (${r.remainingDays}/${r.totalDays} days).`,
    `Charge for ${newPlan.name}: ${formatInr(r.chargePaise)}${r.periodReset ? ` (new ${interval} term ${r.newPeriod.start} to ${r.newPeriod.end})` : ""}.`,
    `Net ${formatInr(r.netPaise)} + GST.`,
  ];
  if (r.netPaise <= 0) {
    return { intent: null, breakdown: null, explanation: [...explanation, "Net is a credit: no payment is collected; record the credit manually."], noPayment: { reason: "net_credit" } };
  }
  return {
    intent: {
      purpose: "plan_change",
      planId: newPlan.id,
      planCode: newPlan.code,
      seats,
      interval,
      ...(r.periodReset ? { newPeriod: r.newPeriod } : {}),
    },
    breakdown: gst(
      [
        { description: `Invoice Parser ${newPlan.name}: ${seats} seat(s), ${r.periodReset ? `${interval} from ${today}` : `prorated ${r.remainingDays}/${r.totalDays} days`}`, taxablePaise: r.chargePaise },
        { description: `Credit: unused ${currentPlan.name} (${r.remainingDays}/${r.totalDays} days)`, taxablePaise: -r.creditPaise },
      ],
      firm,
      supplierStateCode,
    ),
    explanation,
  };
}
