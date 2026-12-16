/**
 * Bridge between database rows and @invoice-parser/billing-engine: builds pricing inputs, quotes
 * renewals / seat changes / plan changes, and produces GST invoice breakdowns.
 */
import {
  compareIstDate,
  computeGstInvoice,
  nextPeriodEnd,
  parseIstDate,
  type PeriodPrice,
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
import { addMonths, billingPeriodOn, freshStart, renewalTerm, type PurchaseIntent, type SubscriptionState, type Term } from "./payments/intent";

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
    periodEnd: s.currentPeriodEnd ? dbDateToIst(s.currentPeriodEnd) : null,
    pendingSeats: s.pendingSeats,
    updatesUntil: s.updatesUntil ? dbDateToIst(s.updatesUntil) : null,
  };
}

/** The licence term of a one-time or free plan; null: no end date. */
export function planTerm(p: Pick<Plan, "termCount" | "termUnit">): Term | null {
  return p.termCount === null ? null : { count: p.termCount, unit: p.termUnit };
}

export function termText(t: Term | null): string {
  if (!t) return "no end date";
  return `${t.count} ${t.unit}${t.count === 1 ? "" : "s"}`;
}

/** What an order for this plan records about it, so the payment applies the plan as it was sold. */
export function planIntentFields(p: Plan): Pick<PurchaseIntent, "kind" | "term" | "updatesMonths"> {
  return { kind: p.kind, term: p.kind === "recurring" ? null : planTerm(p), updatesMonths: p.kind === "one_time" ? p.updatesMonths : null };
}

/**
 * The one-time price of `seats` seats on a one-time plan. The firm's custom one-time prices apply on its current
 * plan; its discount applies as on recurring prices. The engine prices one "period": a one-time purchase is priced
 * as a single period with the one-time unit prices.
 */
export function oneTimePrice(sub: Subscription, plan: Plan, seats: number): PeriodPrice {
  const samePlan = plan.id === sub.planId;
  return periodPrice({
    plan: {
      ...enginePlan(plan),
      perSeatMonthlyPaise: paise(plan.oneTimePerSeatPaise),
      baseFeeMonthlyPaise: paise(plan.oneTimeBaseFeePaise),
    },
    interval: "month",
    seats,
    override: samePlan
      ? { perSeatMonthlyPaise: paiseOrUndefined(sub.customOneTimePerSeatPaise), baseFeeMonthlyPaise: paiseOrUndefined(sub.customOneTimeBaseFeePaise) }
      : undefined,
    discount: subscriptionDiscount(sub),
  });
}

/** The setup fee still to be paid: the firm's own fee (0 waives it), else the plan's; none once paid. */
export function setupFeeDue(sub: Subscription, plan: Plan): number {
  if (sub.setupFeePaidAt) return 0;
  return paise(sub.customSetupFeePaise ?? plan.setupFeePaise);
}

const SETUP_LINE = "Installation and setup (one-time)";

function withSetup(lines: { description: string; taxablePaise: number }[], setupFee: number) {
  return setupFee > 0 ? [...lines, { description: SETUP_LINE, taxablePaise: setupFee }] : lines;
}

function setupNote(setupFee: number): string[] {
  return setupFee > 0 ? [`Plus the one-time setup fee of ${formatInr(setupFee)} + GST, as its own line (not in the taxable amount above).`] : [];
}

function none(...explanation: string[]): Quote {
  return { intent: null, breakdown: null, explanation };
}

function updatesText(plan: Plan): string {
  if (plan.kind !== "one_time") return "";
  return plan.updatesMonths === null ? ", every update included" : `, updates for ${plan.updatesMonths} month(s)`;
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
export function quoteRenewal(firm: Firm, sub: Subscription, plan: Plan, today: IstDate, supplierStateCode: string, setupFee = 0): Quote {
  if (sub.status === "pending") return none("This subscription waits for its first payment: create a purchase link instead.");
  if (plan.kind === "free") return none("A free plan has nothing to renew: no payment is needed. To extend it, use Change free plan.");
  if (sub.currentPeriodEnd === null) return none("This licence has no end date: there is nothing to renew.");
  const oneTimeTerm = plan.kind === "one_time" ? planTerm(plan) : null;
  if (plan.kind === "one_time" && !oneTimeTerm) return none("This one-time plan has no end date: there is nothing to renew.");
  const unit = oneTimeTerm ? termText(oneTimeTerm) : `1 ${sub.interval}`;
  const seats = sub.pendingSeats ?? sub.seats;
  const price = oneTimeTerm ? oneTimePrice(sub, plan, seats) : periodPrice(pricingFor(sub, plan, { seats }));
  const graceDays = graceDaysFor(firm, plan);
  const end = dbDateToIst(sub.currentPeriodEnd);
  const term = renewalTerm({ ...subscriptionState(sub), periodEnd: end }, sub.interval, today, graceDays, oneTimeTerm ?? undefined);
  const line = term.lapsed
    ? `Invoice Parser ${plan.name}: ${seats} seat(s), ${unit}, new term from the date of payment`
    : `Invoice Parser ${plan.name}: ${seats} seat(s), ${unit} renewal from ${d(term.from)}`;
  const termLine = term.lapsed
    ? `The paid term ended on ${d(end)} and the ${graceDays}-day grace period on ${d(term.graceEnd)}: payment starts a new ${unit} term on the payment date (if paid today, ${d(term.from)} to ${d(term.periodEnd)}, exclusive).`
    : `Extends the paid term by ${unit}, from ${d(term.from)} to ${d(term.periodEnd)} (exclusive). If paid on or after ${d(term.graceEnd)} (end of the ${graceDays}-day grace period), a new term starts on the payment date instead.`;
  const explanation = [
    termLine,
    ...(sub.pendingSeats !== null ? [`Priced at ${seats} seat(s): the scheduled decrease from ${sub.seats} seat(s) takes effect with this renewal.`] : []),
    `Gross ${formatInr(price.grossPaise)} - discount ${formatInr(price.discountPaise)} = taxable ${formatInr(price.netPaise)}`,
    ...setupNote(setupFee),
  ];
  return {
    intent: { purpose: "renewal", planId: plan.id, planCode: plan.code, seats, interval: sub.interval, ...planIntentFields(plan), ...(setupFee > 0 ? { setupFeePaise: setupFee } : {}) },
    breakdown: gst(withSetup([{ description: line, taxablePaise: price.netPaise }], setupFee), firm, supplierStateCode),
    explanation,
  };
}

/** The first payment of a subscription that waits for it: the plan starts on the payment date. */
export function quotePurchase(firm: Firm, sub: Subscription, plan: Plan, today: IstDate, supplierStateCode: string, setupFee = 0): Quote {
  if (sub.status !== "pending") return none("Only a subscription waiting for its first payment can be purchased; use a renewal or plan change.");
  const fields = planIntentFields(plan);
  const start = freshStart({ ...fields, interval: sub.interval }, today);
  const startLine = `Starts on the date of payment (if paid today, ${d(start.periodStart)} to ${start.periodEnd ? `${d(start.periodEnd)}, exclusive` : "no end date"}).`;
  const updatesLine =
    plan.kind === "one_time" ? [start.updatesUntil ? `Updates included until ${d(start.updatesUntil)} (exclusive) if paid today.` : "Every update included."] : [];
  let lines: { description: string; taxablePaise: number }[] = [];
  let priceLine: string[] = [];
  if (plan.kind === "free") {
    if (setupFee <= 0) return none("A free plan needs no payment: start it with Change free plan.");
  } else {
    const price = plan.kind === "one_time" ? oneTimePrice(sub, plan, sub.seats) : periodPrice(pricingFor(sub, plan));
    const what = plan.kind === "one_time" ? `one-time licence, ${termText(fields.term ?? null)}${updatesText(plan)}` : `1 ${sub.interval}`;
    lines = [{ description: `Invoice Parser ${plan.name}: ${sub.seats} seat(s), ${what}, from the date of payment`, taxablePaise: price.netPaise }];
    priceLine = [`Gross ${formatInr(price.grossPaise)} - discount ${formatInr(price.discountPaise)} = taxable ${formatInr(price.netPaise)}`];
  }
  const all = withSetup(lines, setupFee);
  if (all.every((l) => l.taxablePaise === 0)) return none("Nothing to pay: the price is zero. Start the plan with Change free plan, or set a price.");
  return {
    intent: { purpose: "purchase", planId: plan.id, planCode: plan.code, seats: sub.seats, interval: sub.interval, ...fields, ...(setupFee > 0 ? { setupFeePaise: setupFee } : {}) },
    breakdown: gst(all, firm, supplierStateCode),
    explanation: [startLine, ...updatesLine, ...priceLine, ...setupNote(setupFee)],
  };
}

/** Extends a one-time plan's updates period by the plan's updates months, for its updates renewal price. */
export function quoteUpdatesRenewal(firm: Firm, sub: Subscription, plan: Plan, today: IstDate, supplierStateCode: string, setupFee = 0): Quote {
  if (sub.status === "pending") return none("This subscription waits for its first payment.");
  if (plan.kind !== "one_time") return none("Updates renewals are sold on one-time plans only; other plans include every update.");
  if (plan.updatesMonths === null) return none("This plan includes every update: there is nothing to renew.");
  if (plan.updatesRenewalPaise === null) return none("This plan does not sell an updates renewal (no price is set).");
  const current = sub.updatesUntil ? dbDateToIst(sub.updatesUntil) : null;
  const from = current && compareIstDate(current, today) > 0 ? current : today;
  const until = addMonths(from, plan.updatesMonths);
  const price = paise(plan.updatesRenewalPaise);
  return {
    intent: {
      purpose: "updates_renewal",
      planId: plan.id,
      planCode: plan.code,
      seats: sub.seats,
      interval: sub.interval,
      kind: plan.kind,
      updatesMonths: plan.updatesMonths,
      ...(setupFee > 0 ? { setupFeePaise: setupFee } : {}),
    },
    breakdown: gst(
      withSetup([{ description: `Invoice Parser ${plan.name}: updates for ${plan.updatesMonths} month(s), ${d(from)} to ${d(until)}`, taxablePaise: price }], setupFee),
      firm,
      supplierStateCode,
    ),
    explanation: [
      current
        ? `Updates are included until ${d(current)} (exclusive)${compareIstDate(current, today) > 0 ? "" : ", which has passed"}: if paid today, until ${d(until)}.`
        : `If paid today, updates are included until ${d(until)} (exclusive).`,
      `Updates renewal ${formatInr(price)} + GST (the firm's discount does not apply).`,
      ...setupNote(setupFee),
    ],
  };
}

/** The one-time setup fee on its own. */
export function quoteSetupFee(firm: Firm, sub: Subscription, plan: Plan, supplierStateCode: string, setupFee: number): Quote {
  if (setupFee <= 0) return none(sub.setupFeePaidAt ? "The setup fee has been paid." : "No setup fee is due (none is set, or it is on an open payment link).");
  return {
    intent: { purpose: "setup_fee", planId: plan.id, planCode: plan.code, seats: sub.seats, interval: sub.interval, kind: plan.kind, setupFeePaise: setupFee },
    breakdown: gst([{ description: SETUP_LINE, taxablePaise: setupFee }], firm, supplierStateCode),
    explanation: [`One-time setup fee ${formatInr(setupFee)} + GST. The plan is not changed.`],
  };
}

export function quoteSeatChange(firm: Firm, sub: Subscription, plan: Plan, toSeats: number, today: IstDate, supplierStateCode: string, setupFee = 0): Quote {
  if (sub.status === "pending") return none("This subscription waits for its first payment.");
  if (plan.kind === "free") return { ...none("A free plan changes seats without payment: use Change free plan."), noPayment: { reason: "free_plan" } };
  if (plan.kind === "one_time") {
    if (toSeats === sub.seats) return none("No change in seats.");
    if (toSeats < sub.seats) return none("A one-time licence is not refunded for fewer seats. Lower the seats with a plan change if needed.");
    const extra = oneTimePrice(sub, plan, toSeats).netPaise - oneTimePrice(sub, plan, sub.seats).netPaise;
    return {
      intent: { purpose: "seat_increase", planId: plan.id, planCode: plan.code, seats: toSeats, interval: sub.interval, ...planIntentFields(plan), ...(setupFee > 0 ? { setupFeePaise: setupFee } : {}) },
      breakdown: gst(withSetup([{ description: `Invoice Parser ${plan.name}: +${toSeats - sub.seats} seat(s), one-time`, taxablePaise: extra }], setupFee), firm, supplierStateCode),
      explanation: [`One-time price of ${toSeats} seat(s) minus ${sub.seats} seat(s): ${formatInr(extra)} + GST. No proration: one-time seats are bought outright.`, ...setupNote(setupFee)],
    };
  }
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
    intent: { purpose: "seat_increase", planId: plan.id, planCode: plan.code, seats: toSeats, interval: sub.interval, ...(setupFee > 0 ? { setupFeePaise: setupFee } : {}) },
    breakdown: gst(withSetup([{ description: line, taxablePaise: r.amountPaise }], setupFee), firm, supplierStateCode),
    explanation: [`Prorated charge ${formatInr(r.amountPaise)} + GST.`, ...pendingDecreaseNote(sub, toSeats), ...explanation, ...setupNote(setupFee)],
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
  setupFee = 0,
): Quote {
  if (sub.status === "pending") return none("This subscription waits for its first payment: cancel it and start it again with the other plan.");
  if (newPlan.kind === "free") return { ...none("Moving to a free plan needs no payment: use Change free plan."), noPayment: { reason: "free_plan" } };
  if (currentPlan.kind !== "recurring" || newPlan.kind !== "recurring") return quoteFreshPlan(firm, sub, currentPlan, newPlan, seats, interval, today, supplierStateCode, setupFee);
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
    return { intent: null, breakdown: null, explanation: [...explanation, "Net is a credit, so there is nothing to pay through Razorpay: make this change at the next renewal instead."], noPayment: { reason: "net_credit" } };
  }
  return {
    intent: {
      purpose: "plan_change",
      planId: newPlan.id,
      planCode: newPlan.code,
      seats,
      interval,
      ...(r.periodReset ? { newPeriod: r.newPeriod } : {}),
      ...(setupFee > 0 ? { setupFeePaise: setupFee } : {}),
    },
    breakdown: gst(
      withSetup([
        { description: `Invoice Parser ${newPlan.name}: ${seats} seat(s), ${r.periodReset ? `${interval} from ${d(today)}` : `prorated ${r.remainingDays}/${r.totalDays} days`}`, taxablePaise: r.chargePaise },
        { description: `Credit: unused ${currentPlan.name} (${r.remainingDays}/${r.totalDays} days)`, taxablePaise: -r.creditPaise },
      ], setupFee),
      firm,
      supplierStateCode,
    ),
    explanation: [...explanation, ...pendingDecreaseNote(sub, seats), ...setupNote(setupFee)],
  };
}

/**
 * A change to or from a one-time plan: the new plan starts on the payment date at its first price. No credit for the
 * old plan is calculated automatically (a one-time purchase is not refunded; a recurring term may deserve a credit,
 * which the admin gives as a discount or records by hand).
 */
function quoteFreshPlan(
  firm: Firm,
  sub: Subscription,
  currentPlan: Plan,
  newPlan: Plan,
  seats: number,
  interval: "month" | "year",
  today: IstDate,
  supplierStateCode: string,
  setupFee: number,
): Quote {
  const fields = planIntentFields(newPlan);
  const start = freshStart({ ...fields, interval }, today);
  const price = newPlan.kind === "one_time" ? oneTimePrice(sub, newPlan, seats) : periodPrice(pricingFor(sub, newPlan, { seats, interval }));
  const what = newPlan.kind === "one_time" ? `one-time licence, ${termText(fields.term ?? null)}${updatesText(newPlan)}` : `1 ${interval}`;
  const newPeriod = newPlan.kind === "recurring" ? { newPeriod: { start: today, end: nextPeriodEnd(today, interval, parseIstDate(today).day) } } : {};
  return {
    intent: { purpose: "plan_change", planId: newPlan.id, planCode: newPlan.code, seats, interval, ...fields, ...newPeriod, ...(setupFee > 0 ? { setupFeePaise: setupFee } : {}) },
    breakdown: gst(withSetup([{ description: `Invoice Parser ${newPlan.name}: ${seats} seat(s), ${what}, from the date of payment`, taxablePaise: price.netPaise }], setupFee), firm, supplierStateCode),
    explanation: [
      `${newPlan.name} starts on the date of payment (if paid today, ${d(start.periodStart)} to ${start.periodEnd ? `${d(start.periodEnd)}, exclusive` : "no end date"}).`,
      `Gross ${formatInr(price.grossPaise)} - discount ${formatInr(price.discountPaise)} = taxable ${formatInr(price.netPaise)}`,
      `No credit for the unused part of ${currentPlan.name} is calculated for changes to or from one-time plans: give a discount or record a credit by hand if one is due.`,
      ...setupNote(setupFee),
    ],
  };
}
