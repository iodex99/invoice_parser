import { describe, expect, it } from 'vitest';
import { candidatesFrom, companiesSummary, matches, namesSummary, peopleSummary, skippedNote } from './access';

const companies = [
  { id: 'a', name: 'ABC Traders' },
  { id: 'b', name: 'Bharat Steel' },
  { id: 'c', name: 'City Foods' },
];
const people = [
  { id: 'u1', name: 'Priya' },
  { id: 'u2', name: 'Rahul' },
  { id: 'u3', name: 'Asha' },
];

describe('names', () => {
  it('lists up to two names, then counts the rest', () => {
    expect(namesSummary([])).toBe('');
    expect(namesSummary(['Priya'])).toBe('Priya');
    expect(namesSummary(['Priya', 'Rahul'])).toBe('Priya and Rahul');
    expect(namesSummary(['Priya', 'Rahul', 'Asha'])).toBe('Priya, Rahul and 1 more');
    expect(namesSummary(['Priya', 'Rahul', 'Asha'], 3)).toBe('Priya, Rahul and Asha');
  });
});

describe('who sees what', () => {
  it('describes the companies a person sees', () => {
    expect(companiesSummary(null, companies)).toBe('Every company');
    expect(companiesSummary([], companies)).toBe('No companies yet');
    expect(companiesSummary(['b'], companies)).toBe('Bharat Steel');
    expect(companiesSummary(['c', 'a'], companies)).toBe('ABC Traders and City Foods');
    expect(companiesSummary(['a', 'b', 'c'], companies)).toBe('All 3 companies');
    // a company that is archived (not in the list) is not named
    expect(companiesSummary(['gone'], companies)).toBe('No companies yet');
  });

  it('describes who works on a company', () => {
    expect(peopleSummary(null, people)).toBe('Only Firm Admins');
    expect(peopleSummary([], people)).toBe('Only Firm Admins');
    expect(peopleSummary(['u2'], people)).toBe('Rahul');
    expect(peopleSummary(['u3', 'u1', 'u2'], people)).toBe('Priya, Rahul and 1 more');
  });

  it('finds by every word typed', () => {
    expect(matches('Bharat Steel Pvt Ltd', 'steel bha')).toBe(true);
    expect(matches('Bharat Steel Pvt Ltd', '')).toBe(true);
    expect(matches('Bharat Steel Pvt Ltd', 'foods')).toBe(false);
  });
});

describe('next invoice', () => {
  const q = ['d1', 'd2', 'd3', 'd4'];
  it('tries the nearest documents first, in the direction moved', () => {
    expect(candidatesFrom(q, 1, 1)).toEqual(['d3', 'd4']);
    expect(candidatesFrom(q, 2, -1)).toEqual(['d2', 'd1']);
    expect(candidatesFrom(q, 3, 1)).toEqual([]);
    expect(candidatesFrom(q, -1, 1)).toEqual([]);
  });

  it('says whose invoices were skipped', () => {
    expect(skippedNote([])).toBeNull();
    expect(skippedNote([{ id: 'd2', locked_by_name: 'Asha' }])).toBe('Skipped 1 invoice Asha has open.');
    expect(
      skippedNote([
        { id: 'd2', locked_by_name: 'Asha' },
        { id: 'd3', locked_by_name: 'Asha' },
      ]),
    ).toBe('Skipped 2 invoices Asha has open.');
    expect(
      skippedNote([
        { id: 'd2', locked_by_name: 'Asha' },
        { id: 'd3', locked_by_name: null },
      ]),
    ).toBe('Skipped 2 invoices Asha and a colleague have open.');
  });
});
