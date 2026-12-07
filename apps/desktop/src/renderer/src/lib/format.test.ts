import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatConfidence,
  formatCount,
  formatDate,
  formatDateTime,
  formatIndian,
  formatINR,
  groupIndian,
  parseIndianNumber,
  parseUserDate,
} from './format';

describe('Indian digit grouping', () => {
  it.each([
    ['0', '0'],
    ['999', '999'],
    ['1000', '1,000'],
    ['100000', '1,00,000'],
    ['1234567', '12,34,567'],
    ['123456789', '12,34,56,789'],
    ['0001234', '1,234'],
  ])('%s -> %s', (input, out) => expect(groupIndian(input)).toBe(out));
});

describe('formatIndian / formatINR', () => {
  it('formats decimal strings without float error', () => {
    expect(formatIndian('1234567.89')).toBe('12,34,567.89');
    expect(formatIndian('0.1')).toBe('0.10');
    expect(formatIndian('99999999999999999.99')).toBe('99,99,99,99,99,99,99,999.99');
  });
  it('rounds half away from zero', () => {
    expect(formatIndian('2.345')).toBe('2.35');
    expect(formatIndian('2.344')).toBe('2.34');
    expect(formatIndian('-2.345')).toBe('-2.35');
    expect(formatIndian('999.995')).toBe('1,000.00');
    expect(formatIndian('-0.001')).toBe('0.00');
  });
  it('accepts numbers and already formatted text', () => {
    expect(formatIndian(1500)).toBe('1,500.00');
    expect(formatIndian('₹ 12,34,567.8')).toBe('12,34,567.80');
    expect(formatIndian('1234.5', 0)).toBe('1,235');
  });
  it('leaves non-numbers alone and blanks empty values', () => {
    expect(formatIndian('abc')).toBe('abc');
    expect(formatIndian(null)).toBe('');
    expect(formatIndian('')).toBe('');
  });
  it('adds the rupee sign', () => {
    expect(formatINR('1234567.891')).toBe('₹12,34,567.89');
    expect(formatINR('-500')).toBe('-₹500.00');
    expect(formatINR(null)).toBe('—');
  });
  it('formats counts', () => {
    expect(formatCount(1234567)).toBe('12,34,567');
    expect(formatCount(undefined)).toBe('—');
  });
});

describe('parseIndianNumber', () => {
  it.each([
    ['12,34,567.89', '1234567.89'],
    ['₹ 1,000', '1000'],
    ['Rs. 500/-', '500'],
    ['INR 2,50,000.00', '250000.00'],
    ['-1,000.5', '-1000.5'],
    ['.5', '0.5'],
    ['−42', '-42'],
  ])('%s -> %s', (input, out) => expect(parseIndianNumber(input)).toBe(out));
  it.each(['', 'abc', '1.2.3', '12a', '-', '.'])('rejects %j', (input) => expect(parseIndianNumber(input)).toBeNull());
});

describe('dates', () => {
  it('formats ISO dates as DD-MM-YYYY without time-zone shift', () => {
    expect(formatDate('2024-04-01')).toBe('01-04-2024');
    expect(formatDate(null)).toBe('—');
  });
  it('treats offset-less timestamps as UTC', () => {
    const local = formatDateTime('2024-04-01T00:00:00');
    const expected = new Date(Date.UTC(2024, 3, 1));
    const pad = (n: number): string => String(n).padStart(2, '0');
    expect(local).toBe(
      `${pad(expected.getDate())}-${pad(expected.getMonth() + 1)}-${expected.getFullYear()} ${pad(expected.getHours())}:${pad(expected.getMinutes())}`,
    );
  });
  it.each([
    ['01-04-2024', '2024-04-01'],
    ['1/4/2024', '2024-04-01'],
    ['31.12.2023', '2023-12-31'],
    ['15-08-24', '2024-08-15'],
    ['2024-02-29', '2024-02-29'],
  ])('parses %s', (input, out) => expect(parseUserDate(input)).toBe(out));
  it.each(['31-02-2024', '29-02-2023', '00-01-2024', '01-13-2024', 'tomorrow', ''])('rejects %j', (input) =>
    expect(parseUserDate(input)).toBeNull(),
  );
});

describe('misc formats', () => {
  it('bytes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(50 * 1024 * 1024)).toBe('50 MB');
  });
  it('confidence', () => {
    expect(formatConfidence(0.874)).toBe('87%');
    expect(formatConfidence(1.4)).toBe('100%');
    expect(formatConfidence(null)).toBe('');
  });
});

describe('edge cases', () => {
  it('reads back the negative amounts formatINR prints', () => {
    expect(parseIndianNumber(formatINR('-500'))).toBe('-500.00');
    expect(parseIndianNumber('-₹ 1,00,000')).toBe('-100000');
    expect(parseIndianNumber('−Rs. 42/-')).toBe('-42');
  });
  it.each(['1e5', '--5', '-', '- ', '+-5', '₹', 'Rs.', '0x10', 'Infinity', 'NaN', '₹-₹5', '5-', '१२३', '１２３'])(
    'still rejects %j',
    (input) => expect(parseIndianNumber(input)).toBeNull(),
  );
  it('shows a dash, not blank text, for whitespace-only amounts', () => {
    expect(formatINR('   ')).toBe('—');
    expect(formatIndian(' \t ')).toBe('');
  });
  it('formats numbers that JavaScript prints in exponent form', () => {
    expect(formatINR(1e21)).toBe('₹1,00,00,00,00,00,00,00,00,00,000.00');
    expect(formatIndian(1e-7, 2)).toBe('0.00');
    expect(formatCount(1e21)).toBe('1,00,00,00,00,00,00,00,00,00,000');
  });
  it('formats zero, negatives and amounts above 99 crore', () => {
    expect(formatINR('0')).toBe('₹0.00');
    expect(formatINR(0)).toBe('₹0.00');
    expect(formatINR('-0.004')).toBe('₹0.00');
    expect(formatINR('1234567890123.456')).toBe('₹12,34,56,78,90,123.46');
    expect(formatINR('abc')).toBe('abc');
    expect(formatINR(undefined)).toBe('—');
  });
  it('does not present an impossible ISO date as a real one', () => {
    expect(formatDate('2024-02-30')).toBe('2024-02-30');
    expect(formatDate('2023-02-29')).toBe('2023-02-29');
    expect(formatDate('2024-02-29')).toBe('29-02-2024');
    expect(formatDate('not a date')).toBe('not a date');
  });
});
