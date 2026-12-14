import { describe, expect, it } from 'vitest';
import { DEFAULT_LEDGER_FILTER, isLedgerFiltered, ledgerFieldShown, orderLedgerFields, type LedgerFilter } from './ledgerFilter';

const f = (part: Partial<LedgerFilter>): LedgerFilter => ({ ...DEFAULT_LEDGER_FILTER, ...part });

describe('ledger names form filter', () => {
  it('finds a box by its label, value, standard name or group', () => {
    expect(ledgerFieldShown('IGST (out of state)', '', 'Output IGST @{rate}%', 'GST', f({ q: 'igst' }))).toBe(true);
    expect(ledgerFieldShown('Freight', 'Freight Inward', '', 'Other charges', f({ q: 'inward' }))).toBe(true);
    expect(ledgerFieldShown('Round off', '', 'Round Off', 'Other charges', f({ q: 'other round' }))).toBe(true);
    expect(ledgerFieldShown('Round off', '', 'Round Off', 'Other charges', f({ q: 'igst' }))).toBe(false);
  });

  it('shows only filled-in boxes or only those using the standard name', () => {
    expect(ledgerFieldShown('Sales', 'Sales GST', '', 'Sales', f({ show: 'filled' }))).toBe(true);
    expect(ledgerFieldShown('Sales', '  ', '', 'Sales', f({ show: 'filled' }))).toBe(false);
    expect(ledgerFieldShown('Sales', '', '', 'Sales', f({ show: 'standard' }))).toBe(true);
    expect(ledgerFieldShown('Sales', 'Sales GST', '', 'Sales', f({ show: 'standard' }))).toBe(false);
  });

  it('orders boxes A to Z or as in the form, and knows when it narrows', () => {
    const boxes = [{ label: 'Sales' }, { label: 'CGST' }, { label: 'Freight' }];
    expect(orderLedgerFields(boxes, 'az').map((b) => b.label)).toEqual(['CGST', 'Freight', 'Sales']);
    expect(orderLedgerFields(boxes, 'form')).toEqual(boxes);
    expect(isLedgerFiltered(f({ order: 'az' }))).toBe(false);
    expect(isLedgerFiltered(f({ show: 'filled' }))).toBe(true);
  });
});
