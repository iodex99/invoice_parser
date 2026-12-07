import { describe, expect, it } from "vitest";
import {
  assertInvoiceInvariants,
  computeGstInvoice,
  financialYearOf,
  formatInvoiceNumber,
  isValidGstin,
  nextPeriodEnd,
  periodBoundary,
  periodContaining,
  periodDays,
  periodPrice,
  proratePlanChange,
  prorateSeatChange,
  remainingDays,
  stateCodeFromGstin,
  type InvoiceBreakdown,
  type Plan,
  type PricingInput,
} from "../src/index.ts";

const basic: Plan = {
  code: "basic",
  name: "Basic",
  perSeatMonthlyPaise: 99_900,
  perSeatAnnualPaise: 999_000,
};
const pro: Plan = {
  code: "pro",
  name: "Pro",
  perSeatMonthlyPaise: 149_900,
  perSeatAnnualPaise: 1_499_000,
  baseFeeMonthlyPaise: 50_000,
  baseFeeAnnualPaise: 500_000,
};
const jan15 = { start: "2026-01-15", end: "2026-02-15" }; // 31 days

describe("periods", () => {
  it("computes monthly anniversaries with month-end clamping", () => {
    expect(nextPeriodEnd("2026-01-15", "month")).toBe("2026-02-15");
    expect(nextPeriodEnd("2026-01-31", "month")).toBe("2026-02-28");
    expect(nextPeriodEnd("2028-01-31", "month")).toBe("2028-02-29");
    expect(nextPeriodEnd("2026-02-28", "month", 31)).toBe("2026-03-31");
    expect(nextPeriodEnd("2026-12-31", "month")).toBe("2027-01-31");
    expect(nextPeriodEnd("2026-08-31", "month")).toBe("2026-09-30");
  });

  it("computes annual anniversaries including leap days", () => {
    expect(nextPeriodEnd("2026-04-01", "year")).toBe("2027-04-01");
    expect(nextPeriodEnd("2028-02-29", "year")).toBe("2029-02-28");
    expect(nextPeriodEnd("2031-02-28", "year", 29)).toBe("2032-02-29");
    expect(periodBoundary("2028-02-29", "year", 4)).toBe("2032-02-29");
  });

  it("does not drift after clamping", () => {
    const anchor = "2026-01-31";
    expect([1, 2, 3, 4].map((n) => periodBoundary(anchor, "month", n))).toEqual([
      "2026-02-28",
      "2026-03-31",
      "2026-04-30",
      "2026-05-31",
    ]);
  });

  it("finds the period containing a date", () => {
    expect(periodContaining("2026-01-31", "month", "2026-03-05")).toEqual({ start: "2026-02-28", end: "2026-03-31" });
    expect(periodContaining("2026-01-31", "month", "2026-03-31")).toEqual({ start: "2026-03-31", end: "2026-04-30" });
    expect(periodContaining("2026-01-31", "month", "2026-01-31")).toEqual({ start: "2026-01-31", end: "2026-02-28" });
    expect(periodContaining("2026-04-01", "year", "2029-03-31")).toEqual({ start: "2028-04-01", end: "2029-04-01" });
    expect(() => periodContaining("2026-04-01", "year", "2026-03-31")).toThrow();
  });

  it("counts total and remaining days (inclusive start, exclusive end)", () => {
    expect(periodDays(jan15)).toBe(31);
    expect(periodDays({ start: "2028-01-01", end: "2029-01-01" })).toBe(366);
    expect(periodDays({ start: "2026-02-01", end: "2026-03-01" })).toBe(28);
    expect(remainingDays(jan15, "2026-01-15")).toBe(31);
    expect(remainingDays(jan15, "2026-02-14")).toBe(1);
    expect(() => remainingDays(jan15, "2026-02-15")).toThrow();
    expect(() => remainingDays(jan15, "2026-01-14")).toThrow();
    expect(() => periodDays({ start: "2026-01-15", end: "2026-01-15" })).toThrow();
  });
});

describe("pricing", () => {
  it("prices per seat with base fee", () => {
    const p = periodPrice({ plan: pro, interval: "month", seats: 3 });
    expect(p).toMatchObject({ perSeatPaise: 149_900, seatsAmountPaise: 449_700, baseFeePaise: 50_000, grossPaise: 499_700, discountPaise: 0, netPaise: 499_700 });
    expect(periodPrice({ plan: pro, interval: "year", seats: 2 }).netPaise).toBe(2 * 1_499_000 + 500_000);
  });

  it("applies a per-firm custom price override", () => {
    const p = periodPrice({ plan: basic, interval: "month", seats: 4, override: { perSeatMonthlyPaise: 79_900 } });
    expect(p.netPaise).toBe(319_600);
    // Override for another interval does not leak.
    expect(periodPrice({ plan: basic, interval: "year", seats: 1, override: { perSeatMonthlyPaise: 1 } }).netPaise).toBe(999_000);
  });

  it("applies percent discounts in basis points with half-up rounding", () => {
    const p = periodPrice({ plan: basic, interval: "month", seats: 1, discount: { type: "percent", basisPoints: 1_250 } });
    // 99_900 * 0.875 = 87_412.5 -> 87_413
    expect(p.netPaise).toBe(87_413);
    expect(p.discountPaise).toBe(12_487);
    expect(p.grossPaise - p.discountPaise).toBe(p.netPaise);
  });

  it("applies fixed discounts capped at the gross price", () => {
    expect(periodPrice({ plan: basic, interval: "month", seats: 1, discount: { type: "fixed", paise: 10_000 } }).netPaise).toBe(89_900);
    expect(periodPrice({ plan: basic, interval: "month", seats: 1, discount: { type: "fixed", paise: 500_000 } }).netPaise).toBe(0);
  });

  it("validates inputs", () => {
    expect(() => periodPrice({ plan: basic, interval: "month", seats: 0 })).toThrow();
    expect(() => periodPrice({ plan: basic, interval: "month", seats: 1.5 })).toThrow();
    expect(() => periodPrice({ plan: { ...basic, perSeatMonthlyPaise: 99.9 }, interval: "month", seats: 1 })).toThrow();
    expect(() => periodPrice({ plan: basic, interval: "month", seats: 1, discount: { type: "percent", basisPoints: 10_001 } })).toThrow();
    expect(() => periodPrice({ plan: { ...basic, maxSeats: 5 }, interval: "month", seats: 6 })).toThrow();
  });
});

describe("seat proration", () => {
  const base: PricingInput = { plan: basic, interval: "month", seats: 3 };

  it("charges the remaining days for a mid-cycle increase, rounding once", () => {
    const r = prorateSeatChange({ pricing: base, toSeats: 5, period: jan15, effectiveDate: "2026-02-01" });
    // 2 seats * 99_900 * 14 / 31 = 90_232.258 -> 90_232
    expect(r).toMatchObject({ kind: "increase", effective: "immediate", remainingDays: 14, totalDays: 31, amountPaise: 90_232 });
    expect(r.nextRenewalNetPaise).toBe(499_500);
  });

  it("charges the whole delta on the first day and one day's worth on the last", () => {
    expect(prorateSeatChange({ pricing: base, toSeats: 5, period: jan15, effectiveDate: "2026-01-15" }).amountPaise).toBe(199_800);
    // 199_800 / 31 = 6_445.16 -> 6_445
    expect(prorateSeatChange({ pricing: base, toSeats: 5, period: jan15, effectiveDate: "2026-02-14" }).amountPaise).toBe(6_445);
  });

  it("rounds exact halves up", () => {
    const tiny: Plan = { code: "t", name: "t", perSeatMonthlyPaise: 15, perSeatAnnualPaise: 150 };
    const period = { start: "2026-04-10", end: "2026-05-10" }; // 30 days
    const r = prorateSeatChange({ pricing: { plan: tiny, interval: "month", seats: 1 }, toSeats: 2, period, effectiveDate: "2026-05-09" });
    expect(r.amountPaise).toBe(1); // 15 / 30 = 0.5 -> 1
  });

  it("rounds once at the end, not per step", () => {
    // 101 paise/seat at 50% off. Rounded nets: 1 seat 50.5 -> 51, 2 seats 101 -> delta 50.
    // Exact: delta 50.5 x 31/31 = 50.5 -> 51 (rounded once).
    const plan: Plan = { code: "x", name: "x", perSeatMonthlyPaise: 101, perSeatAnnualPaise: 1_010 };
    const pricing: PricingInput = { plan, interval: "month", seats: 1, discount: { type: "percent", basisPoints: 5_000 } };
    expect(periodPrice({ ...pricing, seats: 2 }).netPaise - periodPrice(pricing).netPaise).toBe(50);
    const r = prorateSeatChange({ pricing, toSeats: 2, period: jan15, effectiveDate: "2026-01-15" });
    expect(r.amountPaise).toBe(51);
    // 3 seats more at 33.33% off over 10/31 days: 3 * 1001 * 0.6667 * 10 / 31 = 645.84 -> 646
    const plan2: Plan = { code: "y", name: "y", perSeatMonthlyPaise: 1_001, perSeatAnnualPaise: 10_010 };
    const r2 = prorateSeatChange({
      pricing: { plan: plan2, interval: "month", seats: 1, discount: { type: "percent", basisPoints: 3_333 } },
      toSeats: 4,
      period: jan15,
      effectiveDate: "2026-02-05",
    });
    expect(r2.amountPaise).toBe(646);
  });

  it("applies percent discounts to the delta and ignores fixed discounts below the cap", () => {
    const pct = prorateSeatChange({ pricing: { ...base, discount: { type: "percent", basisPoints: 1_000 } }, toSeats: 5, period: jan15, effectiveDate: "2026-02-01" });
    expect(pct.amountPaise).toBe(81_209); // 179_820 * 14 / 31 = 81_209.03
    const fixed = prorateSeatChange({ pricing: { ...base, discount: { type: "fixed", paise: 50_000 } }, toSeats: 5, period: jan15, effectiveDate: "2026-02-01" });
    expect(fixed.amountPaise).toBe(90_232);
    const capped = prorateSeatChange({ pricing: { ...base, discount: { type: "fixed", paise: 400_000 } }, toSeats: 5, period: jan15, effectiveDate: "2026-01-15" });
    expect(capped.amountPaise).toBe(99_500); // net goes 0 -> 99_500
  });

  it("defers decreases to the next renewal with no refund by default", () => {
    const r = prorateSeatChange({ pricing: { ...base, seats: 5 }, toSeats: 3, period: jan15, effectiveDate: "2026-02-01" });
    expect(r).toMatchObject({ kind: "decrease", effective: "next_renewal", amountPaise: 0, nextRenewalNetPaise: 299_700 });
  });

  it("credits decreases when asked", () => {
    const r = prorateSeatChange({ pricing: { ...base, seats: 5 }, toSeats: 3, period: jan15, effectiveDate: "2026-02-01", decreaseMode: "credit" });
    expect(r).toMatchObject({ kind: "decrease", effective: "immediate", amountPaise: -90_232 });
  });

  it("does nothing for a zero seat change", () => {
    const r = prorateSeatChange({ pricing: base, toSeats: 3, period: jan15, effectiveDate: "2026-02-01" });
    expect(r).toMatchObject({ kind: "none", effective: "none", amountPaise: 0 });
  });

  it("handles leap-year annual periods", () => {
    const period = { start: "2028-01-01", end: "2029-01-01" };
    const r = prorateSeatChange({ pricing: { plan: basic, interval: "year", seats: 1 }, toSeats: 2, period, effectiveDate: "2028-12-31" });
    expect(r.totalDays).toBe(366);
    expect(r.remainingDays).toBe(1);
    expect(r.amountPaise).toBe(2_730); // 999_000 / 366 = 2_729.5 -> 2_730
  });

  it("stays exact with very large numbers", () => {
    const big: Plan = { code: "big", name: "big", perSeatMonthlyPaise: 1, perSeatAnnualPaise: 1_000_000_000_000 };
    const period = { start: "2028-01-01", end: "2029-01-01" };
    const r = prorateSeatChange({ pricing: { plan: big, interval: "year", seats: 1_000 }, toSeats: 2_000, period, effectiveDate: "2028-12-31" });
    // 10^15 / 366 = 2_732_240_437_158.469 -> 2_732_240_437_158
    expect(r.amountPaise).toBe(2_732_240_437_158);
    expect(Number.isSafeInteger(r.amountPaise)).toBe(true);
    expect(() =>
      prorateSeatChange({ pricing: { plan: big, interval: "year", seats: 1 }, toSeats: 10_000_000, period, effectiveDate: "2028-01-01" }),
    ).toThrow(/overflow/);
  });

  it("rejects effective dates outside the period", () => {
    expect(() => prorateSeatChange({ pricing: base, toSeats: 5, period: jan15, effectiveDate: "2026-02-15" })).toThrow();
  });
});

describe("plan change proration", () => {
  it("credits unused old plan and charges the new plan for the same interval", () => {
    const r = proratePlanChange({
      from: { plan: basic, interval: "month", seats: 3 },
      to: { plan: { ...pro, baseFeeMonthlyPaise: 0 }, interval: "month", seats: 3 },
      period: jan15,
      effectiveDate: "2026-02-01",
    });
    // credit 299_700 * 14/31 = 135_348.39 -> 135_348; charge 449_700 * 14/31 = 203_090.32 -> 203_090
    expect(r).toMatchObject({ creditPaise: 135_348, chargePaise: 203_090, netPaise: 67_742, periodReset: false, newPeriod: jan15 });
  });

  it("gives a net credit on downgrade", () => {
    const r = proratePlanChange({
      from: { plan: { ...pro, baseFeeMonthlyPaise: 0 }, interval: "month", seats: 3 },
      to: { plan: basic, interval: "month", seats: 3 },
      period: jan15,
      effectiveDate: "2026-02-01",
    });
    expect(r.netPaise).toBe(-67_742);
  });

  it("starts a new period when the interval changes", () => {
    const r = proratePlanChange({
      from: { plan: basic, interval: "month", seats: 2 },
      to: { plan: basic, interval: "year", seats: 2 },
      period: jan15,
      effectiveDate: "2026-02-01",
    });
    expect(r.periodReset).toBe(true);
    expect(r.newPeriod).toEqual({ start: "2026-02-01", end: "2027-02-01" });
    expect(r.chargePaise).toBe(1_998_000);
    expect(r.creditPaise).toBe(90_232); // 199_800 * 14/31
  });
});

function check(b: InvoiceBreakdown) {
  assertInvoiceInvariants(b);
  expect(b.totalPaise).toBe(b.taxablePaise + b.cgstPaise + b.sgstPaise + b.igstPaise);
}

describe("GST", () => {
  it("splits CGST and SGST for intra-state supply", () => {
    const b = computeGstInvoice([{ description: "Basic x3", taxablePaise: 299_700 }], { supplierStateCode: "27", customerStateCode: "27" });
    expect(b).toMatchObject({ supplyType: "intra_state", taxablePaise: 299_700, cgstPaise: 26_973, sgstPaise: 26_973, igstPaise: 0, totalPaise: 353_646 });
    expect(b.lines[0]?.sac).toBe("997331");
    check(b);
  });

  it("charges IGST for inter-state supply", () => {
    const b = computeGstInvoice([{ description: "Basic x3", taxablePaise: 299_700 }], { supplierStateCode: "27", customerStateCode: "29" });
    expect(b).toMatchObject({ supplyType: "inter_state", cgstPaise: 0, sgstPaise: 0, igstPaise: 53_946, totalPaise: 353_646 });
    check(b);
  });

  it("rounds tax per line half-up", () => {
    const intra = computeGstInvoice([{ description: "x", taxablePaise: 50 }], { supplierStateCode: "27", customerStateCode: "27" });
    expect([intra.cgstPaise, intra.sgstPaise]).toEqual([5, 5]); // 4.5 -> 5 each
    const inter = computeGstInvoice([{ description: "x", taxablePaise: 50 }], { supplierStateCode: "27", customerStateCode: "07" });
    expect(inter.igstPaise).toBe(9);
    const proration = computeGstInvoice([{ description: "x", taxablePaise: 90_232 }], { supplierStateCode: "27", customerStateCode: "27" });
    expect(proration.cgstPaise).toBe(8_121); // 8_120.88
    check(intra);
    check(inter);
    check(proration);
  });

  it("handles credit lines and sums per-line rounded taxes", () => {
    const b = computeGstInvoice(
      [
        { description: "Pro (prorated)", taxablePaise: 203_090 },
        { description: "Credit: unused Basic", taxablePaise: -135_348 },
      ],
      { supplierStateCode: "27", customerStateCode: "27" },
    );
    expect(b.lines.map((l) => l.cgstPaise)).toEqual([18_278, -12_181]);
    expect(b).toMatchObject({ taxablePaise: 67_742, cgstPaise: 6_097, sgstPaise: 6_097, totalPaise: 79_936 });
    check(b);
  });

  it("rejects negative invoices, bad state codes, odd rates and empty invoices", () => {
    expect(() => computeGstInvoice([{ description: "x", taxablePaise: -1 }], { supplierStateCode: "27", customerStateCode: "27" })).toThrow(/credit note/);
    expect(() => computeGstInvoice([{ description: "x", taxablePaise: 1 }], { supplierStateCode: "99", customerStateCode: "27" })).toThrow();
    expect(() => computeGstInvoice([{ description: "x", taxablePaise: 1 }], { supplierStateCode: "27", customerStateCode: "27", rateBasisPoints: 1_801 })).toThrow();
    expect(() => computeGstInvoice([], { supplierStateCode: "27", customerStateCode: "27" })).toThrow();
    expect(() => computeGstInvoice([{ description: "x", taxablePaise: 1.5 }], { supplierStateCode: "27", customerStateCode: "27" })).toThrow();
  });

  it("detects tampered breakdowns", () => {
    const b = computeGstInvoice([{ description: "x", taxablePaise: 1_000 }], { supplierStateCode: "27", customerStateCode: "27" });
    expect(() => assertInvoiceInvariants({ ...b, totalPaise: b.totalPaise + 1 })).toThrow(/invariant/);
  });

  it("handles large invoices exactly", () => {
    const b = computeGstInvoice([{ description: "x", taxablePaise: 1_000_000_000_000_000 }], { supplierStateCode: "27", customerStateCode: "07" });
    expect(b.igstPaise).toBe(180_000_000_000_000);
    check(b);
  });

  it("validates GSTINs with the check digit", () => {
    expect(isValidGstin("27AAPFU0939F1ZV")).toBe(true);
    expect(isValidGstin("29AAGCB7383J1Z4")).toBe(true);
    expect(isValidGstin("27AAPFU0939F1ZW")).toBe(false);
    expect(isValidGstin("99AAPFU0939F1ZV")).toBe(false);
    expect(isValidGstin("27aapfu0939f1zv")).toBe(false);
    expect(stateCodeFromGstin("29AAGCB7383J1Z4")).toBe("29");
  });
});

describe("invoice numbering", () => {
  it("uses the Indian financial year", () => {
    expect(financialYearOf("2026-03-31").label).toBe("2025-26");
    expect(financialYearOf("2026-04-01").label).toBe("2026-27");
    expect(financialYearOf("2099-12-31").label).toBe("2099-00");
  });

  it("formats GST-compliant numbers", () => {
    expect(formatInvoiceNumber("OM", financialYearOf("2026-04-01"), 42)).toBe("OM/2026-27/00042");
    expect(() => formatInvoiceNumber("OM", financialYearOf("2026-04-01"), 100_000)).toThrow(/16/);
    expect(() => formatInvoiceNumber("O M", financialYearOf("2026-04-01"), 1)).toThrow();
    expect(() => formatInvoiceNumber("OM", financialYearOf("2026-04-01"), 0)).toThrow();
  });
});
