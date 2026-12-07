import type { IstDate } from "./dates.ts";
import { assertInt, MoneyError, ratMul, ratSub, roundPaise, type Paise } from "./money.ts";
import { nextPeriodEnd, periodDays, remainingDays, type Period } from "./periods.ts";
import { exactPeriodNet, periodPrice, type PricingInput } from "./pricing.ts";

export type SeatDecreaseMode =
  /** Default: the lower seat count applies from the next renewal; nothing is refunded. */
  | "next_renewal"
  /** The decrease applies immediately and the unused portion is returned as a credit. */
  | "credit";

export interface SeatChangeInput {
  /** Pricing of the current subscription (its `seats` is the current seat count). */
  pricing: PricingInput;
  toSeats: number;
  period: Period;
  /** IST date the change takes effect; counts as a remaining day. */
  effectiveDate: IstDate;
  decreaseMode?: SeatDecreaseMode;
}

export interface SeatChangeResult {
  kind: "increase" | "decrease" | "none";
  /** When the new seat count applies. */
  effective: "immediate" | "next_renewal" | "none";
  fromSeats: number;
  toSeats: number;
  remainingDays: number;
  totalDays: number;
  /**
   * Taxable amount for the change: positive = charge now, negative = credit, 0 = nothing.
   * Computed exactly and rounded half-up to the paise once.
   */
  amountPaise: Paise;
  /** Full-period net price at the new seat count (what the next renewal costs). */
  nextRenewalNetPaise: Paise;
}

/**
 * Mid-cycle seat change.
 *
 * Increase: charge = (net(new seats) - net(old seats)) x remaining days / total days, where
 * remaining days count from the effective date (inclusive) to the period end (exclusive). The
 * calculation is exact and rounded half-up once.
 *
 * Decrease: by default takes effect at the next renewal with no refund; with
 * `decreaseMode: "credit"` it takes effect immediately and the same formula yields a credit.
 */
export function prorateSeatChange(input: SeatChangeInput): SeatChangeResult {
  const { pricing, toSeats, period, effectiveDate } = input;
  const fromSeats = pricing.seats;
  assertInt(fromSeats, "fromSeats", { min: 1 });
  assertInt(toSeats, "toSeats", { min: 1 });
  const total = periodDays(period);
  const remaining = remainingDays(period, effectiveDate);
  const nextPricing: PricingInput = { ...pricing, seats: toSeats };
  const nextRenewalNetPaise = periodPrice(nextPricing).netPaise;

  if (toSeats === fromSeats) {
    return { kind: "none", effective: "none", fromSeats, toSeats, remainingDays: remaining, totalDays: total, amountPaise: 0, nextRenewalNetPaise };
  }
  const kind = toSeats > fromSeats ? "increase" : "decrease";
  if (kind === "decrease" && (input.decreaseMode ?? "next_renewal") === "next_renewal") {
    return { kind, effective: "next_renewal", fromSeats, toSeats, remainingDays: remaining, totalDays: total, amountPaise: 0, nextRenewalNetPaise };
  }
  const delta = ratSub(exactPeriodNet(nextPricing), exactPeriodNet(pricing));
  const amountPaise = roundPaise(ratMul(delta, remaining, total), "proration");
  return { kind, effective: "immediate", fromSeats, toSeats, remainingDays: remaining, totalDays: total, amountPaise, nextRenewalNetPaise };
}

export interface PlanChangeInput {
  from: PricingInput;
  to: PricingInput;
  period: Period;
  effectiveDate: IstDate;
  /** Anchor day of month for the new period when the interval changes (defaults to the effective day). */
  anchorDay?: number;
}

export interface PlanChangeResult {
  /** Credit for the unused portion of the current plan (>= 0, shown as a negative line). */
  creditPaise: Paise;
  /** Charge for the new plan (>= 0). */
  chargePaise: Paise;
  /** chargePaise - creditPaise; negative means the customer is owed a credit carried forward. */
  netPaise: Paise;
  remainingDays: number;
  totalDays: number;
  /** The period the new plan runs for after the change. */
  newPeriod: Period;
  /** True when the interval changed and a fresh period starts on the effective date. */
  periodReset: boolean;
}

/**
 * Mid-cycle plan change (upgrade or downgrade, optionally with a different seat count).
 *
 * Credit = net(old) x remaining / total, rounded half-up once.
 * Same interval: charge = net(new) x remaining / total, rounded half-up once; the period is unchanged.
 * Different interval: a new period starts on the effective date and the full new price is charged.
 */
export function proratePlanChange(input: PlanChangeInput): PlanChangeResult {
  const { from, to, period, effectiveDate } = input;
  const total = periodDays(period);
  const remaining = remainingDays(period, effectiveDate);
  const creditPaise = roundPaise(ratMul(exactPeriodNet(from), remaining, total), "credit");
  let chargePaise: Paise;
  let newPeriod: Period;
  const periodReset = from.interval !== to.interval;
  if (!periodReset) {
    chargePaise = roundPaise(ratMul(exactPeriodNet(to), remaining, total), "charge");
    newPeriod = { ...period };
  } else {
    chargePaise = periodPrice(to).netPaise;
    newPeriod = { start: effectiveDate, end: nextPeriodEnd(effectiveDate, to.interval, input.anchorDay) };
  }
  const netPaise = chargePaise - creditPaise;
  if (!Number.isSafeInteger(netPaise)) throw new MoneyError("plan change net overflows");
  return { creditPaise, chargePaise, netPaise, remainingDays: remaining, totalDays: total, newPeriod, periodReset };
}
