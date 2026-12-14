import type { ExportRecord, ExportSummary } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXPORT_FILTER,
  EXPORT_SORTS,
  exportCounts,
  exportSortFrom,
  exportSortValue,
  filterExports,
  isExportFiltered,
  toggleExportSort,
  type ExportFilter,
} from './exportList';

const summary = (over: Partial<ExportSummary>): ExportSummary => ({
  workbooks: [{ name: 'Vouchers', vouchers: 1, rows: 1 }],
  warnings: [],
  masters: { Ledger: ['Sales GST 18%', 'Annapurna Foods'] },
  masters_missing: {},
  excluded: [],
  tally_import_verified: false,
  ...over,
});

const record = (id: string, over: Partial<ExportRecord>): ExportRecord => ({
  id,
  company_id: 'c1',
  created_at: '2026-12-14T05:00:00Z',
  exported: 1,
  excluded: 0,
  sha256: 'x',
  file_kind: 'xlsx',
  summary: summary({}),
  ...over,
});

const now = new Date('2026-12-14T18:00:00Z');

const list = [
  // ready, today, downloaded
  record('today', { exported: 12 }),
  // a master missing in Tally, and one invoice left out
  record('missing', {
    created_at: '2026-12-10T05:00:00Z',
    exported: 16,
    excluded: 1,
    summary: summary({
      masters: { Ledger: ['Courier & Postage', 'Shree Ganesh Trading Co.'] },
      masters_missing: { Ledger: ['Courier & Postage'] },
      excluded: [{ document_id: 'd1', name: 'scan-0042.pdf', reasons: ['No invoice date'] }],
    }),
  }),
  // masters not checked: still ready to import
  record('unchecked', { created_at: '2026-11-01T05:00:00Z', exported: 3, summary: summary({ masters_missing: null }) }),
  // nothing could be exported
  record('empty', {
    created_at: '2026-12-13T05:00:00Z',
    exported: 0,
    excluded: 2,
    summary: summary({
      masters: {},
      excluded: [
        { document_id: 'd2', name: 'bill-a.jpg', reasons: ['No GSTIN'] },
        { document_id: 'd3', name: 'bill-b.jpg', reasons: ['No GSTIN'] },
      ],
    }),
  }),
];

const downloaded = new Set(['today']);
const f = (over: Partial<ExportFilter>): ExportFilter => ({ ...DEFAULT_EXPORT_FILTER, ...over });
const ids = (es: ExportRecord[]): string[] => es.map((e) => e.id);

describe('export list', () => {
  it('shows the newest first by default', () => {
    expect(ids(filterExports(list, DEFAULT_EXPORT_FILTER, downloaded, now))).toEqual(['today', 'empty', 'missing', 'unchecked']);
  });

  it('counts each chip within the search and period', () => {
    expect(exportCounts(list, DEFAULT_EXPORT_FILTER, downloaded, now)).toEqual({
      all: 4,
      ready: 2,
      act: 2,
      left_out: 2,
      not_downloaded: 2,
    });
    expect(ids(filterExports(list, f({ chip: 'ready' }), downloaded, now))).toEqual(['today', 'unchecked']);
    expect(ids(filterExports(list, f({ chip: 'act' }), downloaded, now))).toEqual(['empty', 'missing']);
    expect(ids(filterExports(list, f({ chip: 'not_downloaded' }), downloaded, now))).toEqual(['missing', 'unchecked']);
    expect(exportCounts(list, f({ created: '7' }), downloaded, now).all).toBe(3);
  });

  it('finds an export by a file left out or a ledger it uses', () => {
    expect(ids(filterExports(list, f({ q: 'scan-0042' }), downloaded, now))).toEqual(['missing']);
    expect(ids(filterExports(list, f({ q: 'courier' }), downloaded, now))).toEqual(['missing']);
    expect(ids(filterExports(list, f({ q: 'bill jpg' }), downloaded, now))).toEqual(['empty']);
    expect(ids(filterExports(list, f({ q: 'annapurna' }), downloaded, now))).toEqual(['today', 'unchecked']);
  });

  it('sorts by invoices exported and left out; ties stay newest first', () => {
    expect(ids(filterExports(list, f({ sort: { by: 'exported', desc: true } }), downloaded, now))).toEqual([
      'missing',
      'today',
      'unchecked',
      'empty',
    ]);
    expect(ids(filterExports(list, f({ sort: { by: 'excluded', desc: true } }), downloaded, now))).toEqual([
      'empty',
      'missing',
      'today',
      'unchecked',
    ]);
  });

  it('keeps the sort list, headings and clear state in step', () => {
    for (const o of EXPORT_SORTS) expect(exportSortFrom(o.value)).toEqual(o.sort);
    expect(exportSortValue(DEFAULT_EXPORT_FILTER.sort)).toBe('-created');
    expect(exportSortFrom('bogus')).toEqual(DEFAULT_EXPORT_FILTER.sort);
    expect(toggleExportSort(DEFAULT_EXPORT_FILTER.sort, 'created')).toEqual({ by: 'created', desc: false });
    expect(toggleExportSort(DEFAULT_EXPORT_FILTER.sort, 'excluded')).toEqual({ by: 'excluded', desc: true });
    expect(isExportFiltered(DEFAULT_EXPORT_FILTER)).toBe(false);
    expect(isExportFiltered(f({ sort: { by: 'exported', desc: true } }))).toBe(false);
    expect(isExportFiltered(f({ chip: 'left_out' }))).toBe(true);
  });
});
