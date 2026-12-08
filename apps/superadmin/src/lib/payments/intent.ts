/**
 * What a payment buys, and how a captured payment changes the subscription. Pure functions so
 * they can be unit-tested without a database.
 */
import {
  addDays,
  compareIstDate,
  nextPeriodEnd,
  parseIstDate,
  type BillingInterval,
  type IstDate,
  type Period,
} from "@invoice-parser/billing-engine";
import { z } from "zod";

export const purchaseIntentSchema = z
  .object({
    purpose: z.enum(["renewal", "seat_increase", "plan_change"]),
    planId: z.string().min(1),
    planCode: z.string().min(1),
    seats: z.number().int().min(1),
    interval: z.enum(["month", "year"]),
    newPeriod: z.object({ start: z.string(), end: z.string() }).strict().optional(),
  })
  .strict();
export type PurchaseIntent = z.infer<typeof purchaseIntentSchema>;

export interface SubscriptionState {
  planId: string;
  seats: number;
  interval: BillingInterval;
  status: "active" | "past_due" | "suspended" | "cancelled";
  anchorDay: number;
  /** Start of the paid term (inclusive). */
  periodStart: IstDate;
  /** End of the paid term (exclusive). */
  periodEnd: IstDate;
  pendingSeats: number | null;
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
  sub: Pick<SubscriptionState, "periodStart" | "periodEnd" | "anchorDay">,
  interval: BillingInterval,
  today: IstDate,
  graceDays: number,
): RenewalTerm {
  const graceEnd = addDays(sub.periodEnd, graceDays);
  if (compareIstDate(today, graceEnd) >= 0) {
    const anchorDay = parseIstDate(today).day;
    return { lapsed: true, periodStart: today, from: today, periodEnd: nextPeriodEnd(today, interval, anchorDay), anchorDay, graceEnd };
  }
  return {
    lapsed: false,
    periodStart: sub.periodStart,
    from: sub.periodEnd,
    periodEnd: nextPeriodEnd(sub.periodEnd, interval, sub.anchorDay),
    anchorDay: sub.anchorDay,
    graceEnd,
  };
}

/**
 * Applies a captured purchase.
 *  - renewal: see renewalTerm. Clears a scheduled seat decrease (the renewal was priced at it).
 *  - seat_increase: new seat count, same term. Cancels a scheduled seat decrease: the firm has just paid for
 *    more seats, so the next renewal must not drop below them.
 *  - plan_change: new plan/interval/seats; a new term if the interval changed. Also cancels a scheduled
 *    seat decrease, since the seat count was chosen explicitly with the new plan.
 */
export function applyPurchase(sub: SubscriptionState, intent: PurchaseIntent, today: IstDate, graceDays: number): SubscriptionState {
  switch (intent.purpose) {
    case "renewal": {
      const term = renewalTerm(sub, intent.interval, today, graceDays);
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
      const p: Period | undefined = intent.newPeriod;
      return {
        ...sub,
        planId: intent.planId,
        seats: intent.seats,
        interval: intent.interval,
        pendingSeats: null,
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
  if (compareIstDate(today, sub.periodStart) < 0 || compareIstDate(today, sub.periodEnd) >= 0) return null;
  let start = sub.periodStart;
  let end = nextPeriodEnd(start, sub.interval, sub.anchorDay);
  for (let i = 0; i < 1200 && compareIstDate(end, today) <= 0; i++) {
    start = end;
    end = nextPeriodEnd(start, sub.interval, sub.anchorDay);
  }
  return { start, end };
}
