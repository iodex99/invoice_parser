import { describe, expect, it } from 'vitest';
import { countOf, formatPairs, LEDGER_SECTIONS, parsePairs, PAIR_LISTS, previewName } from './ledger';

describe('ledger mapping form', () => {
  it('previews rate templates like the exporter', () => {
    expect(previewName('Sales @{rate}%', 18)).toBe('Sales @18%');
    expect(previewName('Output CGST @{half}%', 18)).toBe('Output CGST @9%');
    expect(previewName('Input SGST @{half}%', 5)).toBe('Input SGST @2.5%');
  });

  it('round-trips key = value lines', () => {
    const v = { '27AAKFS4821M1Z5': 'Sharma Traders (Pune)', NOS: 'Nos' };
    const text = formatPairs(v);
    expect(text).toBe('27AAKFS4821M1Z5 = Sharma Traders (Pune)\nNOS = Nos');
    expect(parsePairs(text)).toEqual({ ok: true, value: v });
    expect(formatPairs(null)).toBe('');
  });

  it('keeps "=" inside the Tally name and skips blank lines', () => {
    expect(parsePairs('\n a = b = c \n\n')).toEqual({ ok: true, value: { a: 'b = c' } });
  });

  it('upper-cases keys where the exporter compares upper case', () => {
    expect(parsePairs('nos = Nos', true)).toEqual({ ok: true, value: { NOS: 'Nos' } });
  });

  it('reports the line of a problem', () => {
    expect(parsePairs('a = b\nno equals sign')).toMatchObject({ ok: false, error: expect.stringContaining('Line 2') });
    expect(parsePairs('a =')).toMatchObject({ ok: false });
    expect(parsePairs('a = 1\na = 2')).toMatchObject({ ok: false, error: expect.stringContaining('twice') });
    expect(parsePairs('__proto__ = x')).toMatchObject({ ok: false });
  });

  it('covers every ledger setting the server knows', () => {
    // keep in step with tally_templates.vouchers.LedgerMapping
    const keys = new Set([
      ...LEDGER_SECTIONS.flatMap((s) => s.fields.map((f) => f.key)),
      ...PAIR_LISTS.map((p) => p.key),
      'use_inventory',
      'voucher_type_names',
      'bill_by_bill',
      'narration_template',
      'deduct_tds',
      'tds_natures', // JSON view only (rates and limits from the Tally masters)
      'tds_parties', // JSON view only
      'batch_items', // JSON view only (from the Tally masters)
    ]);
    expect(keys.size).toBe(40);
  });
});

describe('pair lists with keys that are Object.prototype members', () => {
  it('accepts them once and still finds real duplicates', () => {
    expect(parsePairs('toString = Misc\nvalueOf = Other')).toEqual({ ok: true, value: { toString: 'Misc', valueOf: 'Other' } });
    expect(parsePairs('hasOwnProperty = A\nhasOwnProperty = B')).toMatchObject({ ok: false, error: expect.stringContaining('Line 2') });
  });
});

describe('countOf', () => {
  it('counts the entries of a name map', () => {
    expect(countOf({ a: 1, b: 2 })).toBe(2);
    expect(countOf(undefined)).toBe(0);
    expect(countOf(['x'])).toBe(0);
  });
});
