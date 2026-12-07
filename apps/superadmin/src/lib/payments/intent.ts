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

/**
 * Applies a captured purchase.
 *  - renewal: extends the paid term by one interval from its current end; if the subscription
 *    lapsed beyond the grace window, a fresh term starts today (new anchor day).
 *  - seat_increase: new seat count, same term.
 *  - plan_change: new plan/interval/seats; a new term if the interval changed.
 */
export function applyPurchase(sub: SubscriptionState, intent: PurchaseIntent, today: IstDate, graceDays: number): SubscriptionState {
  switch (intent.purpose) {
    case "renewal": {
      const lapsed = compareIstDate(today, addDays(sub.periodEnd, graceDays)) >= 0;
      if (lapsed) {
        const anchorDay = parseIstDate(today).day;
        return {
          ...sub,
          planId: intent.planId,
          seats: intent.seats,
          interval: intent.interval,
          status: "active",
          anchorDay,
          periodStart: today,
          periodEnd: nextPeriodEnd(today, intent.interval, anchorDay),
          pendingSeats: null,
        };
      }
      return {
        ...sub,
        planId: intent.planId,
        seats: intent.seats,
        interval: intent.interval,
        status: "active",
        periodEnd: nextPeriodEnd(sub.periodEnd, intent.interval, sub.anchorDay),
        pendingSeats: null,
      };
    }
    case "seat_increase":
      return { ...sub, seats: Math.max(sub.seats, intent.seats) };
    case "plan_change": {
      const p: Period | undefined = intent.newPeriod;
      return {
        ...sub,
        planId: intent.planId,
        seats: intent.seats,
        interval: intent.interval,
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
