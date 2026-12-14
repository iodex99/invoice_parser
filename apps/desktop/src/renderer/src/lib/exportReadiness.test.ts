import type { ExportSummary } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { masterLabel, orderedKinds, readiness, readinessHeadline } from './exportReadiness';

const summary = (over: Partial<ExportSummary> = {}): ExportSummary => ({
  workbooks: [{ name: 'Tally.xlsx', vouchers: 3, rows: 9 }],
  warnings: [],
  masters: { Ledger: ['Purchase Account', 'Input CGST'], 'Voucher type': ['Purchase'] },
  masters_missing: {},
  masters_checked_at: '2026-12-14T07:30:00Z',
  excluded: [],
  tally_import_verified: false,
  ...over,
});

const state = (s: ExportSummary) => Object.fromEntries(readiness(s).map((c) => [c.key, c.state]));

describe('export readiness', () => {
  it('is ready when masters are all found and nothing was left out', () => {
    expect(state(summary())).toEqual({ masters: 'ok', excluded: 'ok', warnings: 'ok' });
    expect(readinessHeadline(readiness(summary()))).toEqual({ state: 'ok', text: 'Ready to import' });
  });
  it('says masters were not checked when no Tally masters were read', () => {
    const s = summary({ masters_missing: null });
    expect(state(s).masters).toBe('info');
    expect(readinessHeadline(readiness(s)).text).toBe('Ready to import; masters not checked');
  });
  it('lists what to act on first', () => {
    const s = summary({
      masters_missing: { Ledger: ['Input CGST'] },
      excluded: [{ document_id: 'd1', name: 'inv.pdf', reasons: ['No supplier GSTIN'] }],
      warnings: ['Voucher number repeated'],
    });
    expect(state(s)).toEqual({ masters: 'act', excluded: 'act', warnings: 'act' });
    expect(readiness(s)[0]?.detail).toMatch(/^1 master of 3 not in Tally/);
    expect(readinessHeadline(readiness(s))).toEqual({ state: 'act', text: '3 things to look at before importing' });
  });
  it('orders master kinds as Tally needs them created', () => {
    expect(orderedKinds({ 'Stock item': [], Ledger: [], Other: [], 'Voucher type': [] })).toEqual([
      'Voucher type',
      'Ledger',
      'Stock item',
      'Other',
    ]);
    expect(masterLabel('Godown')).toBe('Godowns');
    expect(masterLabel('Other')).toBe('Other');
  });
});
