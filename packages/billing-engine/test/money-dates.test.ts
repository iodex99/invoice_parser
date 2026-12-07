import { describe, expect, it } from "vitest";
import {
  addDays,
  addMonthsClamped,
  assertPaise,
  daysBetween,
  daysInMonth,
  formatInr,
  isIstDate,
  isLeapYear,
  istDateStart,
  mulDivPaise,
  rational,
  roundHalfUp,
  sumPaise,
  toIstDate,
} from "../src/index.ts";

describe("money", () => {
  it("rejects floats, NaN and unsafe integers", () => {
    expect(() => assertPaise(1.5)).toThrow();
    expect(() => assertPaise(Number.NaN)).toThrow();
    expect(() => assertPaise(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(() => assertPaise(-1, "x", { nonNegative: true })).toThrow();
    expect(() => assertPaise(Number.MAX_SAFE_INTEGER)).not.toThrow();
  });

  it("rounds half away from zero", () => {
    expect(roundHalfUp(rational(5, 10))).toBe(1n);
    expect(roundHalfUp(rational(4, 10))).toBe(0n);
    expect(roundHalfUp(rational(15, 10))).toBe(2n);
    expect(roundHalfUp(rational(-5, 10))).toBe(-1n);
    expect(roundHalfUp(rational(-4, 10))).toBe(0n);
    expect(roundHalfUp(rational(7, -2))).toBe(-4n);
  });

  it("multiplies and divides exactly even for large amounts", () => {
    // 9e13 paise * 365 would exceed 2^53 as a float product; bigint keeps it exact.
    expect(mulDivPaise(90_000_000_000_000, 365, 365)).toBe(90_000_000_000_000);
    expect(mulDivPaise(100, 1, 3)).toBe(33);
    expect(mulDivPaise(100, 2, 3)).toBe(67);
    expect(() => mulDivPaise(Number.MAX_SAFE_INTEGER, 2, 1)).toThrow(/overflow/);
  });

  it("sums with overflow detection", () => {
    expect(sumPaise([1, 2, 3])).toBe(6);
    expect(() => sumPaise([Number.MAX_SAFE_INTEGER, 1])).toThrow(/overflow/);
  });

  it("formats INR with Indian grouping", () => {
    expect(formatInr(0)).toBe("₹0.00");
    expect(formatInr(5)).toBe("₹0.05");
    expect(formatInr(99_900)).toBe("₹999.00");
    expect(formatInr(12_345_678)).toBe("₹1,23,456.78");
    expect(formatInr(1_000_000_000)).toBe("₹1,00,00,000.00");
    expect(formatInr(-150)).toBe("-₹1.50");
  });
});

describe("IST dates", () => {
  it("converts instants to IST calendar dates at the +05:30 boundary", () => {
    expect(toIstDate(new Date("2026-03-31T18:29:59.999Z"))).toBe("2026-03-31");
    expect(toIstDate(new Date("2026-03-31T18:30:00.000Z"))).toBe("2026-04-01");
    expect(toIstDate(Date.parse("2026-12-31T23:00:00Z"))).toBe("2027-01-01");
  });

  it("gives the instant an IST day starts", () => {
    expect(istDateStart("2026-04-01").toISOString()).toBe("2026-03-31T18:30:00.000Z");
    expect(toIstDate(istDateStart("2028-02-29"))).toBe("2028-02-29");
  });

  it("validates dates", () => {
    expect(isIstDate("2028-02-29")).toBe(true);
    expect(isIstDate("2027-02-29")).toBe(false);
    expect(isIstDate("2026-13-01")).toBe(false);
    expect(isIstDate("2026-1-01")).toBe(false);
    expect(isIstDate(20260101)).toBe(false);
  });

  it("knows leap years and month lengths", () => {
    expect(isLeapYear(2024)).toBe(true);
    expect(isLeapYear(2100)).toBe(false);
    expect(isLeapYear(2000)).toBe(true);
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2026, 4)).toBe(30);
  });

  it("adds days and counts days across leap days and year ends", () => {
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysBetween("2028-01-01", "2029-01-01")).toBe(366);
    expect(daysBetween("2026-01-01", "2027-01-01")).toBe(365);
    expect(daysBetween("2026-02-01", "2026-01-01")).toBe(-31);
  });

  it("adds months with month-end clamping and anchor", () => {
    expect(addMonthsClamped("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonthsClamped("2028-01-31", 1)).toBe("2028-02-29");
    expect(addMonthsClamped("2026-02-28", 1, 31)).toBe("2026-03-31");
    expect(addMonthsClamped("2026-03-31", 1)).toBe("2026-04-30");
    expect(addMonthsClamped("2026-12-15", 1)).toBe("2027-01-15");
    expect(addMonthsClamped("2026-01-15", -1)).toBe("2025-12-15");
    expect(addMonthsClamped("2028-02-29", 12)).toBe("2029-02-28");
  });
});
