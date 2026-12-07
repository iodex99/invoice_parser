import {
  assertInt,
  assertPaise,
  MoneyError,
  ratCompare,
  rational,
  ratMul,
  ratSub,
  roundPaise,
  type Paise,
  type Rational,
} from "./money.ts";
import type { BillingInterval } from "./periods.ts";

/** 100% = 10_000 basis points. */
export const BASIS_POINTS = 10_000;

export interface Plan {
  code: string;
  name: string;
  /** Price per seat for one monthly period. */
  perSeatMonthlyPaise: Paise;
  /** Price per seat for one annual period. */
  perSeatAnnualPaise: Paise;
  /** Optional flat fee per monthly period, independent of seats. */
  baseFeeMonthlyPaise?: Paise;
  /** Optional flat fee per annual period, independent of seats. */
  baseFeeAnnualPaise?: Paise;
  minSeats?: number;
  maxSeats?: number;
}

/** A per-firm negotiated price that replaces the plan's list price for the fields given. */
export interface CustomPriceOverride {
  perSeatMonthlyPaise?: Paise;
  perSeatAnnualPaise?: Paise;
  baseFeeMonthlyPaise?: Paise;
  baseFeeAnnualPaise?: Paise;
}

export type Discount =
  /** Percentage of the gross period price, in basis points (1000 = 10%). */
  | { type: "percent"; basisPoints: number }
  /** Fixed amount off each period, capped at the gross price. */
  | { type: "fixed"; paise: Paise };

export interface PricingInput {
  plan: Plan;
  interval: BillingInterval;
  seats: number;
  override?: CustomPriceOverride | undefined;
  discount?: Discount | undefined;
}

export interface PeriodPrice {
  planCode: string;
  interval: BillingInterval;
  seats: number;
  perSeatPaise: Paise;
  seatsAmountPaise: Paise;
  baseFeePaise: Paise;
  grossPaise: Paise;
  discountPaise: Paise;
  /** Taxable value for one full period (gross - discount), before GST. */
  netPaise: Paise;
}

export function validatePlan(plan: Plan): void {
  if (!plan.code) throw new MoneyError("plan code is required");
  assertPaise(plan.perSeatMonthlyPaise, "perSeatMonthlyPaise", { nonNegative: true });
  assertPaise(plan.perSeatAnnualPaise, "perSeatAnnualPaise", { nonNegative: true });
  if (plan.baseFeeMonthlyPaise !== undefined) assertPaise(plan.baseFeeMonthlyPaise, "baseFeeMonthlyPaise", { nonNegative: true });
  if (plan.baseFeeAnnualPaise !== undefined) assertPaise(plan.baseFeeAnnualPaise, "baseFeeAnnualPaise", { nonNegative: true });
  if (plan.minSeats !== undefined) assertInt(plan.minSeats, "minSeats", { min: 1 });
  if (plan.maxSeats !== undefined) assertInt(plan.maxSeats, "maxSeats", { min: plan.minSeats ?? 1 });
}

export function validateDiscount(discount: Discount): void {
  if (discount.type === "percent") {
    assertInt(discount.basisPoints, "discount basisPoints", { min: 0, max: BASIS_POINTS });
  } else {
    assertPaise(discount.paise, "discount paise", { nonNegative: true });
  }
}

function unitPrices(input: PricingInput): { perSeat: Paise; baseFee: Paise } {
  const { plan, interval, override } = input;
  if (interval === "month") {
    return {
      perSeat: override?.perSeatMonthlyPaise ?? plan.perSeatMonthlyPaise,
      baseFee: override?.baseFeeMonthlyPaise ?? plan.baseFeeMonthlyPaise ?? 0,
    };
  }
  return {
    perSeat: override?.perSeatAnnualPaise ?? plan.perSeatAnnualPaise,
    baseFee: override?.baseFeeAnnualPaise ?? plan.baseFeeAnnualPaise ?? 0,
  };
}

function validateInput(input: PricingInput): void {
  validatePlan(input.plan);
  if (input.interval !== "month" && input.interval !== "year") {
    throw new MoneyError(`invalid interval ${String(input.interval)}`);
  }
  assertInt(input.seats, "seats", { min: input.plan.minSeats ?? 1, ...(input.plan.maxSeats !== undefined ? { max: input.plan.maxSeats } : {}) });
  if (input.override) {
    for (const [k, v] of Object.entries(input.override)) {
      if (v !== undefined) assertPaise(v as number, `override.${k}`, { nonNegative: true });
    }
  }
  if (input.discount) validateDiscount(input.discount);
}

/**
 * Exact (unrounded) net price for one full period. Used internally so that proration can
 * round exactly once at the very end.
 */
export function exactPeriodNet(input: PricingInput): Rational {
  validateInput(input);
  const { perSeat, baseFee } = unitPrices(input);
  const gross = rational(BigInt(perSeat) * BigInt(input.seats) + BigInt(baseFee));
  const d = input.discount;
  if (!d) return gross;
  if (d.type === "percent") {
    return ratMul(gross, BASIS_POINTS - d.basisPoints, BASIS_POINTS);
  }
  const off = rational(d.paise);
  return ratCompare(off, gross) >= 0 ? rational(0) : ratSub(gross, off);
}

/** Price of one full period, rounded to paise (discount rounded half-up). */
export function periodPrice(input: PricingInput): PeriodPrice {
  validateInput(input);
  const { perSeat, baseFee } = unitPrices(input);
  const seatsAmount = roundPaise(rational(BigInt(perSeat) * BigInt(input.seats)), "seatsAmount");
  const gross = roundPaise(rational(BigInt(seatsAmount) + BigInt(baseFee)), "gross");
  const net = roundPaise(exactPeriodNet(input), "net");
  return {
    planCode: input.plan.code,
    interval: input.interval,
    seats: input.seats,
    perSeatPaise: perSeat,
    seatsAmountPaise: seatsAmount,
    baseFeePaise: baseFee,
    grossPaise: gross,
    discountPaise: gross - net,
    netPaise: net,
  };
}
