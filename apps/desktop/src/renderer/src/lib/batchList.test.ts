import type { Batch } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  BATCH_SORTS,
  DEFAULT_BATCH_FILTER,
  batchSortFrom,
  batchSortValue,
  contentCounts,
  filterBatches,
  isBatchFiltered,
  toggleBatchSort,
  type BatchFilter,
} from './batchList';
import { createdWithin } from './period';

const batch = (over: Partial<Batch>): Batch => ({
  id: over.name ?? 'x',
  company_id: 'c1',
  name: 'X',
  status: 'open',
  created_at: '2026-12-14T05:00:00Z',
  documents_by_status: {},
  documents: 0,
  ...over,
});

// 14 Dec 2026, 23:30 in India
const now = new Date('2026-12-14T18:00:00Z');

const list = [
  batch({ name: 'Upload 14-12-2026 10:30', created_at: '2026-12-14T05:00:00Z', documents: 4,
    documents_by_status: { processing: 1, needs_review: 2, auto_ready: 1 } }),
  batch({ name: 'November purchases', status: 'paused', created_at: '2026-12-10T05:00:00Z', documents: 7,
    documents_by_status: { needs_review: 5, failed: 1, approved: 1 } }),
  batch({ name: 'October sales', status: 'done', created_at: '2026-11-01T05:00:00Z', documents: 3,
    documents_by_status: { exported: 3 } }),
  batch({ name: 'empty one', status: 'cancelled', created_at: '2026-12-13T19:00:00Z' }),
];

const f = (over: Partial<BatchFilter>): BatchFilter => ({ ...DEFAULT_BATCH_FILTER, ...over });
const names = (bs: Batch[]): string[] => bs.map((b) => b.name);

describe('batch list', () => {
  it('shows the newest first by default', () => {
    expect(names(filterBatches(list, DEFAULT_BATCH_FILTER, now))).toEqual([
      'Upload 14-12-2026 10:30',
      'empty one',
      'November purchases',
      'October sales',
    ]);
  });

  it('counts "today" in India time', () => {
    // 13 Dec 19:00 UTC is 14 Dec 00:30 in India
    expect(createdWithin(list[3]!.created_at, 'today', now)).toBe(true);
    expect(createdWithin(list[3]!.created_at, 'today', new Date('2026-12-13T18:00:00Z'))).toBe(false);
    expect(names(filterBatches(list, f({ created: '7' }), now))).toHaveLength(3);
    expect(names(filterBatches(list, f({ created: '30' }), now))).toHaveLength(3);
    expect(names(filterBatches(list, f({ created: 'any' }), now))).toHaveLength(4);
  });

  it('searches the name by every word and filters by status', () => {
    expect(names(filterBatches(list, f({ q: 'purchases nov' }), now))).toEqual(['November purchases']);
    expect(names(filterBatches(list, f({ q: '14-12' }), now))).toEqual(['Upload 14-12-2026 10:30']);
    expect(names(filterBatches(list, f({ status: 'paused' }), now))).toEqual(['November purchases']);
  });

  it('counts each content chip within the other filters', () => {
    expect(contentCounts(list, DEFAULT_BATCH_FILTER, now)).toEqual({ all: 4, reading: 1, review: 2, problems: 1, empty: 1 });
    expect(contentCounts(list, f({ created: 'today', content: 'review' }), now)).toEqual({
      all: 2,
      reading: 1,
      review: 1,
      problems: 0,
      empty: 1,
    });
    expect(names(filterBatches(list, f({ content: 'problems' }), now))).toEqual(['November purchases']);
    expect(names(filterBatches(list, f({ content: 'empty' }), now))).toEqual(['empty one']);
    // an invoice that must be fixed is one to check, as everywhere else, not a file that could not be read
    expect(contentCounts([batch({ documents: 1, documents_by_status: { blocked: 1 } })], DEFAULT_BATCH_FILTER, now)).toMatchObject({
      review: 1,
      problems: 0,
    });
  });

  it('sorts by name, files, review and status; ties stay newest first', () => {
    expect(names(filterBatches(list, f({ sort: { by: 'name', desc: false } }), now))).toEqual([
      'empty one',
      'November purchases',
      'October sales',
      'Upload 14-12-2026 10:30',
    ]);
    expect(names(filterBatches(list, f({ sort: { by: 'documents', desc: true } }), now))[0]).toBe('November purchases');
    expect(names(filterBatches(list, f({ sort: { by: 'review', desc: true } }), now))).toEqual([
      'November purchases',
      'Upload 14-12-2026 10:30',
      'empty one',
      'October sales',
    ]);
    expect(names(filterBatches(list, f({ sort: { by: 'status', desc: false } }), now))).toEqual([
      'Upload 14-12-2026 10:30',
      'November purchases',
      'October sales',
      'empty one',
    ]);
  });

  it('keeps the sort list, headings and clear state in step', () => {
    for (const o of BATCH_SORTS) expect(batchSortFrom(o.value)).toEqual(o.sort);
    expect(batchSortValue(DEFAULT_BATCH_FILTER.sort)).toBe('-created');
    expect(batchSortFrom('bogus')).toEqual(DEFAULT_BATCH_FILTER.sort);
    expect(toggleBatchSort(DEFAULT_BATCH_FILTER.sort, 'created')).toEqual({ by: 'created', desc: false });
    expect(toggleBatchSort(DEFAULT_BATCH_FILTER.sort, 'name')).toEqual({ by: 'name', desc: false });
    expect(toggleBatchSort(DEFAULT_BATCH_FILTER.sort, 'documents')).toEqual({ by: 'documents', desc: true });
    expect(isBatchFiltered(DEFAULT_BATCH_FILTER)).toBe(false);
    expect(isBatchFiltered(f({ sort: { by: 'name', desc: false } }))).toBe(false);
    expect(isBatchFiltered(f({ created: 'today' }))).toBe(true);
  });
});
