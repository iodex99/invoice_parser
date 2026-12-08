/** Ordering and defaults for plan pickers in the admin UI. */

interface PickablePlan {
  code: string;
  minSeats: number;
  maxSeats: number | null;
  perSeatMonthlyPaise: bigint;
  perSeatAnnualPaise: bigint;
}

/** Smallest plans first: by minimum seats, then per-seat price, then code. */
export function sortPlansForPicker<P extends PickablePlan>(plans: readonly P[]): P[] {
  return [...plans].sort(
    (a, b) =>
      a.minSeats - b.minSeats ||
      (a.perSeatMonthlyPaise < b.perSeatMonthlyPaise ? -1 : a.perSeatMonthlyPaise > b.perSeatMonthlyPaise ? 1 : 0) ||
      (a.perSeatAnnualPaise < b.perSeatAnnualPaise ? -1 : a.perSeatAnnualPaise > b.perSeatAnnualPaise ? 1 : 0) ||
      a.code.localeCompare(b.code),
  );
}

/**
 * The default for "Start subscription": the smallest plan (see sortPlansForPicker) at its minimum seat count,
 * so the preselected values are always valid for the plan. Null when there is no plan to offer.
 */
export function defaultStartSelection<P extends PickablePlan>(plans: readonly P[]): { plan: P; seats: number } | null {
  const plan = sortPlansForPicker(plans)[0];
  return plan ? { plan, seats: plan.minSeats } : null;
}

/** Keeps a seat count inside a plan's limits (used when the operator switches plan in the form). */
export function clampSeats(seats: number, plan: Pick<PickablePlan, "minSeats" | "maxSeats">): number {
  if (!Number.isFinite(seats) || seats < plan.minSeats) return plan.minSeats;
  if (plan.maxSeats !== null && seats > plan.maxSeats) return plan.maxSeats;
  return Math.trunc(seats);
}
