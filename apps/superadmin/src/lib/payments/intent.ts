/**
 * What a payment buys, and how a captured payment changes the subscription. Pure functions so
 * they can be unit-tested without a database.
 */
import {
  addDays,
  addMonthsClamped,
  compareIstDate,
  nextPeriodEnd,
  parseIstDate,
  type BillingInterval,
  type IstDate,
  type Period,
} from "@invoice-parser/billing-engine";
import { z } from "zod";

export const PURPOSES = ["purchase", "renewal", "seat_increase", "plan_change", "updates_renewal", "setup_fee"] as const;
export type PlanKind = "recurring" | "one_time" | "free";

/** A licence term of a one-time or free plan: count units from its start. */
export const termSchema = z.object({ count: z.number().int().min(1).max(1200), unit: z.enum(["day", "month", "year"]) }).strict();
export type Term = z.infer<typeof termSchema>;

export const purchaseIntentSchema = z
  .object({
    purpose: z.enum(PURPOSES),
    planId: z.string().min(1),
    planCode: z.string().min(1),
    seats: z.number().int().min(1),
    interval: z.enum(["month", "year"]),
    newPeriod: z.object({ start: z.string(), end: z.string() }).strict().optional(),
    /** The kind of the plan bought, as it was when the order was created. Absent on older orders: recurring. */
    kind: z.enum(["recurring", "one_time", "free"]).optional(),
    /** one_time and free: the term bought; null = no end date. */
    term: termSchema.nullable().optional(),
    /** one_time: months of updates included, or added by an updates renewal; null = every update. */
    updatesMonths: z.number().int().min(1).max(1200).nullable().optional(),
    /** The one-time setup fee included in this order (taxable paise; absent or 0: none). */
    setupFeePaise: z.number().int().min(0).optional(),
  })
  .strict();
export type PurchaseIntent = z.infer<typeof purchaseIntentSchema>;

/** End (exclusive) of a term starting on `start`. Months and years keep the start's day, clamped to the month end. */
export function termEnd(start: IstDate, term: Term): IstDate {
  if (term.unit === "day") return addDays(start, term.count);
  return addMonthsClamped(start, term.unit === "month" ? term.count : term.count * 12, parseIstDate(start).day);
}

/** Months added to a date, keeping its day (clamped). */
export function addMonths(date: IstDate, months: number): IstDate {
  return addMonthsClamped(date, months, parseIstDate(date).day);
}

export interface SubscriptionState {
  planId: string;
  seats: number;
  interval: BillingInterval;
  status: "pending" | "active" | "past_due" | "suspended" | "cancelled";
  anchorDay: number;
  /** Start of the paid term (inclusive). */
  periodStart: IstDate;
  /** End of the paid term (exclusive); null: no end date (or, while pending, not started). */
  periodEnd: IstDate | null;
  pendingSeats: number | null;
  /** End (exclusive) of the updates included; null: every update. */
  updatesUntil: IstDate | null;
}

/** The paid term a renewal paid on `today` buys. */
export interface RenewalTerm {
  /** True when today is on or after the end of the grace window: the renewal starts a fresh term today. */
  lapsed: boolean;
  /** Start of the paid term after the renewal (inclusive). For a continuing term this is unchanged. */
  periodStart: IstDate;
  /** Start of the newly paid interval: the old term end, or today for a lapsed subscription. */
  from: IstDate;
  /** End of the paid term after the renewal (exclusive). */
  periodEnd: IstDate;
  anchorDay: number;
  /** Last day a payment still continues the old term (exclusive bound: periodEnd + grace). */
  graceEnd: IstDate;
}

/**
 * What a renewal paid on `today` does: extend the paid term by one interval from its current end, or, if the
 * subscription lapsed beyond the grace window, start a fresh term today (new anchor day). Used both to quote
 * the renewal and to apply it, so the quote and the result agree.
 */
export function renewalTerm(
  sub: Pick<SubscriptionState, "periodStart" | "anchorDay"> & { periodEnd: IstDate },
  interval: BillingInterval,
  today: IstDate,
  graceDays: number,
  /** For a one-time plan with a term: the term bought again, instead of one interval. */
  term?: Term,
): RenewalTerm {
  const graceEnd = addDays(sub.periodEnd, graceDays);
  if (compareIstDate(today, graceEnd) >= 0) {
    const anchorDay = parseIstDate(today).day;
    const periodEnd = term ? termEnd(today, term) : nextPeriodEnd(today, interval, anchorDay);
    return { lapsed: true, periodStart: today, from: today, periodEnd, anchorDay, graceEnd };
  }
  return {
    lapsed: false,
    periodStart: sub.periodStart,
    from: sub.periodEnd,
    periodEnd: term ? termEnd(sub.periodEnd, term) : nextPeriodEnd(sub.periodEnd, interval, sub.anchorDay),
    anchorDay: sub.anchorDay,
    graceEnd,
  };
}

/**
 * What a first purchase (or a move to a one-time or free plan) paid on `today` starts: the plan's first interval or
 * term from today, and its updates period.
 */
export function freshStart(intent: Pick<PurchaseIntent, "kind" | "interval" | "term" | "updatesMonths">, today: IstDate) {
  const anchorDay = parseIstDate(today).day;
  const kind = intent.kind ?? "recurring";
  const periodEnd = kind === "recurring" ? nextPeriodEnd(today, intent.interval, anchorDay) : intent.term ? termEnd(today, intent.term) : null;
  const updatesUntil = kind === "one_time" && intent.updatesMonths ? addMonths(today, intent.updatesMonths) : null;
  return { anchorDay, periodStart: today, periodEnd, updatesUntil };
}

/**
 * Applies a captured purchase.
 *  - purchase: the first payment of a subscription that waited for it: starts the plan today (see freshStart).
 *  - updates_renewal: extends the updates period by updatesMonths, from its end or from today if it already ended.
 *  - setup_fee: changes nothing on the subscription (the payment records the fee as paid).
 *  - renewal: see renewalTerm. Clears a scheduled seat decrease (the renewal was priced at it).
 *  - seat_increase: new seat count, same term. Cancels a scheduled seat decrease: the firm has just paid for
 *    more seats, so the next renewal must not drop below them.
 *  - plan_change: new plan/interval/seats; a new term if the interval changed. Also cancels a scheduled
 *    seat decrease, since the seat count was chosen explicitly with the new plan.
 */
export function applyPurchase(sub: SubscriptionState, intent: PurchaseIntent, today: IstDate, graceDays: number): SubscriptionState {
  switch (intent.purpose) {
    case "purchase":
      return { ...sub, planId: intent.planId, seats: intent.seats, interval: intent.interval, status: "active", pendingSeats: null, ...freshStart(intent, today) };
    case "updates_renewal": {
      if (!intent.updatesMonths) throw new Error("an updates renewal needs a number of months");
      const base = sub.updatesUntil && compareIstDate(sub.updatesUntil, today) > 0 ? sub.updatesUntil : today;
      return { ...sub, updatesUntil: addMonths(base, intent.updatesMonths) };
    }
    case "setup_fee":
      return sub;
    case "renewal": {
      if (sub.periodEnd === null) throw new Error("a subscription without an end date cannot be renewed");
      const term = renewalTerm({ ...sub, periodEnd: sub.periodEnd }, intent.interval, today, graceDays, intent.kind === "one_time" && intent.term ? intent.term : undefined);
      return {
        ...sub,
        planId: intent.planId,
        seats: intent.seats,
        interval: intent.interval,
        status: "active",
        anchorDay: term.anchorDay,
        periodStart: term.periodStart,
        periodEnd: term.periodEnd,
        pendingSeats: null,
      };
    }
    case "seat_increase":
      return { ...sub, seats: Math.max(sub.seats, intent.seats), pendingSeats: null };
    case "plan_change": {
      if (intent.kind === "one_time" || intent.kind === "free") {
        // A one-time or free plan starts its own term today; a credit for the old plan is handled by hand.
        return { ...sub, planId: intent.planId, seats: intent.seats, interval: intent.interval, status: "active", pendingSeats: null, ...freshStart(intent, today) };
      }
      const p: Period | undefined = intent.newPeriod;
      return {
        ...sub,
        planId: intent.planId,
        seats: intent.seats,
        interval: intent.interval,
        pendingSeats: null,
        updatesUntil: null,
        ...(p ? { periodStart: p.start, periodEnd: p.end, anchorDay: parseIstDate(p.start).day } : {}),
      };
    }
  }
}

/**
 * The billing period (one interval long) containing `today` within the paid term, stepping from
 * the term start with the anchor day. Used for proration. Returns null if today is outside the term.
 */
export function billingPeriodOn(sub: Pick<SubscriptionState, "periodStart" | "periodEnd" | "interval" | "anchorDay">, today: IstDate): Period | null {
  if (sub.periodEnd === null) return null;
  if (compareIstDate(today, sub.periodStart) < 0 || compareIstDate(today, sub.periodEnd) >= 0) return null;
  let start = sub.periodStart;
  let end = nextPeriodEnd(start, sub.interval, sub.anchorDay);
  for (let i = 0; i < 1200 && compareIstDate(end, today) <= 0; i++) {
    start = end;
    end = nextPeriodEnd(start, sub.interval, sub.anchorDay);
  }
  return { start, end };
}
