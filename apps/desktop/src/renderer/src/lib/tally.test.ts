import { describe, expect, it } from 'vitest';
import { mergeMapping, sourceLine } from './tally';

describe('mergeMapping', () => {
  it('replaces ledger names the file decided and keeps the rest', () => {
    const cur = { sales_ledger: 'Sales @{rate}%', round_off_ledger: 'Rounding', use_inventory: true };
    const out = mergeMapping(cur, { sales_ledger: 'Sales Account - Local GST', sales_ledger_interstate: null });
    expect(out).toEqual({
      sales_ledger: 'Sales Account - Local GST',
      sales_ledger_interstate: null,
      round_off_ledger: 'Rounding',
      use_inventory: true,
    });
  });

  it('combines name lists, the file winning for the same key', () => {
    const cur = { party_ledger_by_gstin: { A: 'Old A', B: 'Kept B' }, unit_aliases: { PCS: 'Pcs' } };
    const out = mergeMapping(cur, { party_ledger_by_gstin: { A: 'Tally A', C: 'Tally C' }, unit_aliases: { NOS: 'Nos' } });
    expect(out.party_ledger_by_gstin).toEqual({ A: 'Tally A', B: 'Kept B', C: 'Tally C' });
    expect(out.unit_aliases).toEqual({ PCS: 'Pcs', NOS: 'Nos' });
  });

  it('takes a list as it is when there was none', () => {
    expect(mergeMapping({}, { overrides: { 'sales:5': 'Sales 5%' } })).toEqual({ overrides: { 'sales:5': 'Sales 5%' } });
  });
});

describe('sourceLine', () => {
  const src = { kinds: {}, used: 0, repeated: 0 };
  it('says what each masters file added', () => {
    expect(sourceLine({ ...src, label: 'Statutory Masters', masters: 104 })).toBe(
      'Statutory Masters: 104 masters, none used for invoices',
    );
    expect(sourceLine({ ...src, label: 'Payroll Masters', masters: 44, repeated: 44 })).toBe(
      'Payroll Masters: 44 masters, none used for invoices, 44 already in an earlier file',
    );
    expect(sourceLine({ ...src, label: 'Accounting Masters', masters: 114, used: 111, repeated: 1 })).toBe(
      'Accounting Masters: 114 masters, 111 used, 1 already in an earlier file, 2 not needed for invoices',
    );
  });
});
