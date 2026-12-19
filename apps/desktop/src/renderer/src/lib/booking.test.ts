import type { Booking } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { bookingSide, expenseLine, newNames, shownProblems } from './booking';

const booking = (over: Partial<Booking> = {}): Booking => ({
  checked: true,
  problems: [],
  category: 'purchase',
  voucher_type: 'Purchase',
  entries: [
    { ledger: 'Swift Logistics', amount: '1180.00', dr_cr: 'Cr', known: true },
    { ledger: 'Freight Inward', amount: '1180.00', dr_cr: 'Dr', known: true },
  ],
  items: [],
  party: { ledger: 'Swift Logistics', printed: 'SWIFT LOGISTICS', gstin: null, known: true, similar: [] },
  ledger_from: null,
  bill_ledger: null,
  supplier_ledger: null,
  in_tally: null,
  ...over,
});

describe('the In Tally panel', () => {
  it('says why a bill goes to its ledger', () => {
    expect(expenseLine(booking())).toBe('Goes to the purchase ledger.');
    expect(expenseLine(booking({ ledger_from: 'supplier', supplier_ledger: 'Freight Inward' }))).toBe(
      'Bills from Swift Logistics go to Freight Inward.',
    );
    expect(expenseLine(booking({ ledger_from: 'bill', bill_ledger: 'Repairs', supplier_ledger: 'Freight Inward' }))).toBe(
      'Only this bill goes to Repairs.',
    );
    expect(expenseLine(booking({ supplier_ledger: '*' }))).toBe('Bills from Swift Logistics go to the purchase ledger.');
    expect(expenseLine(booking({ ledger_from: 'sac' }))).toMatch(/SAC/);
  });

  it('asks about an expense ledger only for what the company buys', () => {
    expect(bookingSide(booking({ category: 'debit_note' }))).toBe('purchase');
    expect(bookingSide(booking({ category: 'sales' }))).toBe('sales');
    expect(bookingSide(booking({ category: null }))).toBeNull();
  });

  it('says what happens to names Tally does not have', () => {
    expect(newNames(booking())).toBeNull();
    const entries = booking().entries.map((e) => ({ ...e, known: false }));
    expect(newNames(booking({ entries: entries.slice(0, 1) }))).toMatch(/^New in Tally\? Leave it as it is:/);
    expect(newNames(booking({ entries }))).toMatch(/^New in Tally\? Leave them as they are:/);
  });

  it('does not repeat the bill found in Tally among the problems', () => {
    const p = (code: string) => ({ code, message: code, severity: 'warning' });
    expect(shownProblems(booking({ problems: [p('already_in_tally'), p('unit_differs')] }))).toEqual([p('unit_differs')]);
  });
});
