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
import { dbDateToIst, istDateDisplay as d } from "./ist";
import { billingPeriodOn, renewalTerm, type PurchaseIntent, type SubscriptionState } from "./payments/intent";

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

/** Grace days after the paid term before a renewal starts a fresh term: the firm override, else the plan's. */
export function graceDaysFor(firm: Pick<Firm, "graceDaysOverride">, plan: Pick<Plan, "graceDays">): number {
  return firm.graceDaysOverride ?? plan.graceDays;
}

function pendingDecreaseNote(sub: Subscription, toSeats: number): string[] {
  if (sub.pendingSeats === null) return [];
  return [`Cancels the decrease to ${sub.pendingSeats} seat(s) scheduled for the next renewal: the renewal will be at ${toSeats} seat(s).`];
}

/**
 * Quotes a renewal exactly as applyPurchase will apply it if paid today (see renewalTerm): one interval from
 * the current term end, or, for a subscription past its grace window, a fresh term starting on the payment date.
 */
export function quoteRenewal(firm: Firm, sub: Subscription, plan: Plan, today: IstDate, supplierStateCode: string): Quote {
  const seats = sub.pendingSeats ?? sub.seats;
  const price = periodPrice(pricingFor(sub, plan, { seats }));
  const graceDays = graceDaysFor(firm, plan);
  const term = renewalTerm(subscriptionState(sub), sub.interval, today, graceDays);
  const line = term.lapsed
    ? `Invoice Parser ${plan.name}: ${seats} seat(s), 1 ${sub.interval}, new term from the date of payment`
    : `Invoice Parser ${plan.name}: ${seats} seat(s), 1 ${sub.interval} renewal from ${d(term.from)}`;
  const termLine = term.lapsed
    ? `The paid term ended on ${d(dbDateToIst(sub.currentPeriodEnd))} and the ${graceDays}-day grace period on ${d(term.graceEnd)}: payment starts a new ${sub.interval} term on the payment date (if paid today, ${d(term.from)} to ${d(term.periodEnd)}, exclusive).`
    : `Extends the paid term by one ${sub.interval}, from ${d(term.from)} to ${d(term.periodEnd)} (exclusive). If paid on or after ${d(term.graceEnd)} (end of the ${graceDays}-day grace period), a new term starts on the payment date instead.`;
  const explanation = [
    termLine,
    ...(sub.pendingSeats !== null ? [`Priced at ${seats} seat(s): the scheduled decrease from ${sub.seats} seat(s) takes effect with this renewal.`] : []),
    `Gross ${formatInr(price.grossPaise)} - discount ${formatInr(price.discountPaise)} = taxable ${formatInr(price.netPaise)}`,
  ];
  return {
    intent: { purpose: "renewal", planId: plan.id, planCode: plan.code, seats, interval: sub.interval },
    breakdown: gst([{ description: line, taxablePaise: price.netPaise }], firm, supplierStateCode),
    explanation,
  };
}

export function quoteSeatChange(firm: Firm, sub: Subscription, plan: Plan, toSeats: number, today: IstDate, supplierStateCode: string): Quote {
  const state = subscriptionState(sub);
  const period = billingPeriodOn(state, today);
  if (!period) return { intent: null, breakdown: null, explanation: ["Subscription is not in a paid term today; renew first."] };
  const r = prorateSeatChange({ pricing: pricingFor(sub, plan), toSeats, period, effectiveDate: today });
  const explanation = [
    `Billing period ${d(period.start)} to ${d(period.end)} (exclusive): ${r.remainingDays} of ${r.totalDays} days remaining from ${d(today)}.`,
    `Next renewal at ${toSeats} seat(s): ${formatInr(r.nextRenewalNetPaise)} + GST.`,
  ];
  if (r.kind === "none") return { intent: null, breakdown: null, explanation: ["No change in seats.", ...explanation] };
  if (r.kind === "decrease") {
    return { intent: null, breakdown: null, explanation: [`Decrease to ${toSeats} seat(s) takes effect at the next renewal; no refund.`, ...explanation], noPayment: { reason: "seat_decrease" } };
  }
  const line = `Invoice Parser ${plan.name}: +${toSeats - sub.seats} seat(s), prorated ${r.remainingDays}/${r.totalDays} days (${d(today)} to ${d(period.end)})`;
  return {
    intent: { purpose: "seat_increase", planId: plan.id, planCode: plan.code, seats: toSeats, interval: sub.interval },
    breakdown: gst([{ description: line, taxablePaise: r.amountPaise }], firm, supplierStateCode),
    explanation: [`Prorated charge ${formatInr(r.amountPaise)} + GST.`, ...pendingDecreaseNote(sub, toSeats), ...explanation],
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
    `Charge for ${newPlan.name}: ${formatInr(r.chargePaise)}${r.periodReset ? ` (new ${interval} term ${d(r.newPeriod.start)} to ${d(r.newPeriod.end)}, exclusive)` : ""}.`,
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
        { description: `Invoice Parser ${newPlan.name}: ${seats} seat(s), ${r.periodReset ? `${interval} from ${d(today)}` : `prorated ${r.remainingDays}/${r.totalDays} days`}`, taxablePaise: r.chargePaise },
        { description: `Credit: unused ${currentPlan.name} (${r.remainingDays}/${r.totalDays} days)`, taxablePaise: -r.creditPaise },
      ],
      firm,
      supplierStateCode,
    ),
    explanation: [...explanation, ...pendingDecreaseNote(sub, seats)],
  };
}
