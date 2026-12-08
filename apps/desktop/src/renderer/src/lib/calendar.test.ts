import { describe, expect, it } from 'vitest';
import { addMonths, monthGrid, spokenDate, todayIso } from './calendar';

describe('month grid', () => {
  it('starts weeks on Monday and fills whole weeks', () => {
    const june2026 = monthGrid(2026, 5); // 1 June 2026 is a Monday
    expect(june2026[0]![0]).toEqual({ iso: '2026-06-01', day: 1, inMonth: true });
    expect(june2026.every((w) => w.length === 7)).toBe(true);
    expect(june2026.flat().filter((d) => d.inMonth)).toHaveLength(30);
  });

  it("shows the neighbouring months' days around the edges", () => {
    const feb2028 = monthGrid(2028, 1); // leap year; 1 Feb 2028 is a Tuesday
    expect(feb2028[0]![0]).toEqual({ iso: '2028-01-31', day: 31, inMonth: false });
    expect(feb2028.flat().filter((d) => d.inMonth).at(-1)!.iso).toBe('2028-02-29');
  });

  it('moves across years', () => {
    expect(addMonths(2026, 11, 1)).toEqual({ year: 2027, month: 0 });
    expect(addMonths(2026, 0, -1)).toEqual({ year: 2025, month: 11 });
  });

  it('takes today in India, not UTC', () => {
    expect(todayIso(new Date('2026-03-31T19:00:00Z'))).toBe('2026-04-01'); // 00:30 IST
    expect(todayIso(new Date('2026-03-31T18:00:00Z'))).toBe('2026-03-31');
  });

  it('reads dates aloud in words', () => {
    expect(spokenDate('2026-06-15')).toBe('15 June 2026');
  });
});
