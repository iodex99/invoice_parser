/**
 * Money is always an integer number of paise (1 INR = 100 paise), held in a JS `number`
 * and asserted to be a safe integer. Intermediate multiplication/division is done in
 * `bigint` so that products never lose precision; results are converted back only after
 * rounding, and re-checked with `Number.isSafeInteger`.
 *
 * Rounding rule everywhere: half-up on the magnitude ("half away from zero"), so
 * 0.5 paise -> 1 paise and -0.5 paise -> -1 paise.
 */

export type Paise = number;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

/** Throws unless `value` is a safe integer (optionally non-negative). */
export function assertPaise(value: number, label = "amount", opts: { nonNegative?: boolean } = {}): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new MoneyError(`${label} must be a safe integer number of paise, got ${String(value)}`);
  }
  if (opts.nonNegative === true && value < 0) {
    throw new MoneyError(`${label} must not be negative, got ${value}`);
  }
}

/** Throws unless `value` is a safe integer count (seats, days, basis points ...). */
export function assertInt(value: number, label: string, opts: { min?: number; max?: number } = {}): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new MoneyError(`${label} must be a safe integer, got ${String(value)}`);
  }
  if (opts.min !== undefined && value < opts.min) {
    throw new MoneyError(`${label} must be >= ${opts.min}, got ${value}`);
  }
  if (opts.max !== undefined && value > opts.max) {
    throw new MoneyError(`${label} must be <= ${opts.max}, got ${value}`);
  }
}

/** Exact rational number with a positive bigint denominator. */
export interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

function absBig(v: bigint): bigint {
  return v < 0n ? -v : v;
}

export function rational(num: bigint | number, den: bigint | number = 1n): Rational {
  const n = typeof num === "bigint" ? num : BigInt(num);
  const d = typeof den === "bigint" ? den : BigInt(den);
  if (d === 0n) throw new MoneyError("division by zero");
  return d < 0n ? { num: -n, den: -d } : { num: n, den: d };
}

export function ratAdd(a: Rational, b: Rational): Rational {
  return rational(a.num * b.den + b.num * a.den, a.den * b.den);
}

export function ratSub(a: Rational, b: Rational): Rational {
  return rational(a.num * b.den - b.num * a.den, a.den * b.den);
}

export function ratMul(a: Rational, num: bigint | number, den: bigint | number = 1n): Rational {
  const n = typeof num === "bigint" ? num : BigInt(num);
  const d = typeof den === "bigint" ? den : BigInt(den);
  return rational(a.num * n, a.den * d);
}

export function ratCompare(a: Rational, b: Rational): number {
  const l = a.num * b.den;
  const r = b.num * a.den;
  return l < r ? -1 : l > r ? 1 : 0;
}

/** Round a rational to the nearest integer, half away from zero. */
export function roundHalfUp(r: Rational): bigint {
  const mag = absBig(r.num);
  const q = mag / r.den;
  const rem = mag % r.den;
  const rounded = rem * 2n >= r.den ? q + 1n : q;
  return r.num < 0n ? -rounded : rounded;
}

/** Converts a bigint to a safe-integer `number`, throwing on overflow. */
export function toSafeNumber(v: bigint, label = "amount"): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new MoneyError(`${label} overflows the safe integer range`);
  }
  return Number(v);
}

/** Rounds a rational amount of paise to integer paise (half-up), with overflow check. */
export function roundPaise(r: Rational, label = "amount"): Paise {
  return toSafeNumber(roundHalfUp(r), label);
}

/** `amount * num / den` rounded half-up once, computed exactly. */
export function mulDivPaise(amount: Paise, num: number, den: number, label = "amount"): Paise {
  assertPaise(amount, label);
  assertInt(num, "numerator");
  assertInt(den, "denominator");
  return roundPaise(rational(BigInt(amount) * BigInt(num), BigInt(den)), label);
}

/** Sum of paise amounts with a safe-integer check on the result. */
export function sumPaise(values: readonly Paise[], label = "sum"): Paise {
  let total = 0n;
  for (const v of values) {
    assertPaise(v, label);
    total += BigInt(v);
  }
  return toSafeNumber(total, label);
}

/** Converts whole rupees to paise (rupees must be an integer). */
export function rupees(r: number): Paise {
  assertInt(r, "rupees");
  return toSafeNumber(BigInt(r) * 100n, "rupees");
}

/**
 * Formats paise as Indian rupees with Indian digit grouping, e.g. 12345678 -> "₹1,23,456.78".
 * Pure integer arithmetic; no floating point.
 */
export function formatInr(paise: Paise): string {
  assertPaise(paise);
  const neg = paise < 0;
  const abs = BigInt(Math.abs(paise));
  const whole = (abs / 100n).toString();
  const frac = (abs % 100n).toString().padStart(2, "0");
  let grouped: string;
  if (whole.length <= 3) {
    grouped = whole;
  } else {
    const last3 = whole.slice(-3);
    let rest = whole.slice(0, -3);
    const parts: string[] = [];
    while (rest.length > 2) {
      parts.unshift(rest.slice(-2));
      rest = rest.slice(0, -2);
    }
    if (rest.length > 0) parts.unshift(rest);
    grouped = `${parts.join(",")},${last3}`;
  }
  return `${neg ? "-" : ""}₹${grouped}.${frac}`;
}
