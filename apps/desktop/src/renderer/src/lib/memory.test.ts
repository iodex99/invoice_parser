import type { CompanyMemory, MemorySupplier, PartyHistory } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { coverageAdvice, coverageLine, evidence, filterSuppliers, historyLine, itemOffers, monthsText, seenText, toLookAt } from './memory';

const mem = (over: Partial<CompanyMemory['coverage']> = {}, bills: Partial<CompanyMemory['bills']> = {}): CompanyMemory => ({
  version: 1,
  coverage: { masters_at: null, transactions_at: null, date_from: '2026-04-03', date_to: '2026-10-30', missing_months: [], due: false, ...over },
  bills: { kept: 120, counted: 110, without_ways: 0, ...bills },
  habits: [],
  suppliers: [],
  suppliers_total: 0,
  gone: [],
});
const supplier = (over: Partial<MemorySupplier>): MemorySupplier => ({
  party: 'Swift', ledger: 'Freight', bills: 0, seen: [], last: null, chosen_on: null, changed: null, can_follow: false, ...over,
});
const past: PartyHistory = {
  bills: 12, last: [], date_from: '03-04-2026', date_to: '19-08-2026', ledgers: [{ ledger: 'Freight', bills: 11 }, { ledger: '*', bills: 1 }], items: ['Pipe', 'Rod'], low: '900.00', high: '1180.00',
};

describe('what the app knows', () => {
  it('names months that were not read', () => {
    expect(monthsText([])).toBe('');
    expect(monthsText(['2026-07'])).toBe('July 2026');
    expect(monthsText(['2026-07', '2026-08'])).toBe('July and August 2026');
    expect(monthsText(['2026-11', '2026-12', '2027-01'])).toBe('November, December 2026 and January 2027');
  });

  it('says what was read and what would help', () => {
    expect(coverageLine(mem())).toBe('120 bills in Tally, 03-04-2026 to 30-10-2026.');
    expect(coverageLine(mem({ date_from: null }))).toContain('No transactions');
    expect(coverageAdvice(mem())).toEqual([]);
    const all = coverageAdvice(mem({ missing_months: ['2026-07'], due: true }, { without_ways: 3 }));
    expect(all).toHaveLength(3);
    expect(all[0]).toContain('3 bills read by an older version');
    expect(all[1]).toBe('Not read: July 2026.');
  });

  it('counts the bills behind a habit', () => {
    expect(evidence({ bills: 14, of: 16, tally: 'x' })).toBe('14 of 16 bills');
    expect(evidence({ bills: 16, of: 16, tally: 'x' })).toBe('All 16 bills');
    expect(evidence({ bills: 1, of: 1, tally: 'x' })).toBe('1 bill');
    expect(evidence({ bills: 0, of: 9, tally: null })).toBe('9 bills, more than one way');
    expect(evidence({ bills: 0, of: 0, tally: null })).toBe('No bills show it');
  });

  it('lists suppliers with where their bills went', () => {
    expect(seenText(supplier({}))).toBe('No bills read');
    expect(seenText(supplier({ bills: 4, seen: [{ ledger: '*', bills: 4 }] }))).toBe('Purchase ledger, all 4 bills');
    const mixed = supplier({ party: 'Adviser', bills: 5, seen: [{ ledger: 'Fees', bills: 4 }, { ledger: '', bills: 1 }], can_follow: true });
    expect(seenText(mixed)).toBe('Fees 4, Several on one bill 1');
    expect(filterSuppliers([supplier({}), mixed], 'fees')).toEqual([mixed]);
    expect(toLookAt([supplier({}), mixed])).toEqual([mixed]);
  });
});

describe('a party’s past in review', () => {
  it('sums it up in a line', () => {
    expect(historyLine(past, 'purchase')).toBe(
      '12 bills in Tally from 03-04-2026 to 19-08-2026, ₹900.00 to ₹1,180.00, to Freight (11 of 12), the purchase ledger (1 of 12).',
    );
    expect(historyLine({ ...past, ledgers: past.ledgers.slice(0, 1) }, 'purchase')).toContain(', to Freight.');
    expect(historyLine({ ...past, bills: 1, low: '900.00', high: '900.00', date_to: '03-04-2026' }, 'sales')).toBe(
      '1 bill in Tally on 03-04-2026, ₹900.00.',
    );
  });

  it('offers what the party sold before after names that look alike', () => {
    expect(itemOffers(['Rod 12mm', 'Pipe'], past)).toEqual(['Rod 12mm', 'Pipe', 'Rod']);
    expect(itemOffers([], null)).toEqual([]);
    expect(itemOffers([], { ...past, items: ['1', '2', '3', '4', '5'] })).toHaveLength(4);
  });
});
