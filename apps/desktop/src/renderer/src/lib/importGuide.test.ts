import type { ExportRecord, ExportSummary } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { expectedVouchers, exportStage, importSteps, missingMastersText } from './importGuide';

const record = (over: Partial<ExportSummary> = {}, kind: 'xlsx' | 'zip' = 'xlsx'): ExportRecord => ({
  id: 'e1',
  company_id: 'c1',
  created_at: '2026-12-14T07:30:00Z',
  exported: 3,
  excluded: 0,
  sha256: 'ab'.repeat(32),
  file_kind: kind,
  summary: {
    workbooks: [{ name: 'Tally.xlsx', vouchers: 3, rows: 9 }],
    warnings: [],
    masters: { Ledger: ['Purchase Account', 'Input CGST'], 'Voucher type': ['Purchase'] },
    masters_missing: {},
    masters_checked_at: '2026-12-14T07:30:00Z',
    excluded: [],
    tally_import_verified: false,
    ...over,
  },
});

const keys = (e: ExportRecord): string[] => importSteps(e, 'Shree Ganesh Trading Co.').map((s) => s.key);

describe('import guide', () => {
  it('has four steps when every master is already in Tally', () => {
    expect(keys(record())).toEqual(['file', 'company', 'import', 'check']);
    const steps = importSteps(record(), 'Shree Ganesh Trading Co.');
    expect(steps[1]?.title).toBe('Open Shree Ganesh Trading Co. in TallyPrime');
    expect(steps[3]?.title).toBe('Check that Tally imported 3 vouchers');
    expect(steps[3]?.detail).toMatch(/does not check the import for you/);
  });

  it('asks for the missing masters first, in the order Tally needs them', () => {
    const e = record({ masters_missing: { Ledger: ['Input CGST'], 'Voucher type': ['Purchase'] } });
    expect(keys(e)).toEqual(['file', 'company', 'masters', 'import', 'check']);
    const step = importSteps(e, 'X').find((s) => s.key === 'masters');
    expect(step?.title).toBe('Create the 2 missing masters first');
    expect(step?.groups?.map((g) => g.label)).toEqual(['Voucher types', 'Ledgers']);
    expect(missingMastersText(e)).toBe('Voucher types:\n  Purchase\n\nLedgers:\n  Input CGST');
  });

  it('puts the masters file before the vouchers, and what it cannot hold to be created by hand', () => {
    const missing = { Ledger: ['New Supplier'], 'Voucher type': ['GST Purchase'] };
    const file = { created: { Ledger: ['New Supplier'] }, by_hand: { 'Voucher type': ['GST Purchase'] }, sha256: 'cd'.repeat(32) };
    const e = record({ masters_missing: missing, masters_file: file });
    expect(keys(e)).toEqual(['file', 'company', 'byhand', 'masters', 'import', 'check']);
    const steps = importSteps(e, 'X');
    expect(steps[2]?.title).toBe('Create 1 master by hand');
    expect(steps[3]).toMatchObject({ title: 'Import the masters file (1 new master)', mastersFile: true });
    expect(steps[4]?.title).toBe('Then import the vouchers file');
    expect(missingMastersText(e)).toBe('Voucher types:\n  GST Purchase');
    // nothing could be put in a file: all by hand, as before
    const none = record({ masters_missing: missing, masters_file: { created: {}, by_hand: missing, sha256: null } });
    expect(keys(none)).toEqual(['file', 'company', 'masters', 'import', 'check']);
    expect(importSteps(none, 'X')[2]?.mastersFile).toBeUndefined();
  });

  it('says when the masters were not checked', () => {
    const step = importSteps(record({ masters_missing: null }), 'X').find((s) => s.key === 'masters');
    expect(step?.title).toBe('Make sure the 3 masters the file uses exist');
  });

  it('counts the vouchers of every workbook in an older package', () => {
    const e = record(
      {
        workbooks: [
          { name: 'Purchase.xlsx', vouchers: 1, rows: 3 },
          { name: 'Sales.xlsx', vouchers: 2, rows: 5 },
        ],
      },
      'zip',
    );
    expect(expectedVouchers(e)).toBe(3);
    expect(importSteps(e, 'X').find((s) => s.key === 'import')?.detail).toMatch(/Purchase\.xlsx, Sales\.xlsx/);
  });

  it('points at the next thing to do', () => {
    const e = record();
    expect(exportStage(0, null, new Set())).toBe('make');
    expect(exportStage(5, e, new Set())).toBe('download'); // a file not yet downloaded comes first
    expect(exportStage(5, e, new Set(['e1']))).toBe('make');
    expect(exportStage(0, e, new Set(['e1']))).toBe('import');
    expect(exportStage(0, { ...e, exported: 0 }, new Set())).toBe('import');
  });
});
