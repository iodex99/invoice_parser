/** Finding exports in the export list: search, filters, counts and sorting (pure, unit-tested). */
import type { ExportRecord } from '@invoice-parser/shared-types';
import { matches } from './access';
import { readiness, readinessHeadline } from './exportReadiness';
import { createdWithin, type CreatedFilter } from './period';

export { CREATED_FILTERS, type CreatedFilter } from './period';

export type ExportChip = 'all' | 'ready' | 'act' | 'left_out' | 'not_downloaded';
export type ExportSortColumn = 'created' | 'exported' | 'excluded';
export interface ExportSort {
  by: ExportSortColumn;
  desc: boolean;
}

export interface ExportFilter {
  q: string;
  created: CreatedFilter;
  chip: ExportChip;
  sort: ExportSort;
}

export const DEFAULT_EXPORT_FILTER: ExportFilter = { q: '', created: 'any', chip: 'all', sort: { by: 'created', desc: true } };

export const EXPORT_CHIPS: { value: ExportChip; label: string; title?: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'ready', label: 'Ready to import', title: 'Nothing to look at before importing into Tally' },
  { value: 'act', label: 'Something to look at', title: 'Missing Tally masters or warnings to see before importing' },
  { value: 'left_out', label: 'Invoices left out', title: 'Exports where some approved invoices were not exported' },
  { value: 'not_downloaded', label: 'Not downloaded here', title: 'Not yet downloaded on this computer' },
];

export const EXPORT_SORTS: { value: string; label: string; sort: ExportSort }[] = [
  { value: '-created', label: 'Newest first', sort: { by: 'created', desc: true } },
  { value: 'created', label: 'Oldest first', sort: { by: 'created', desc: false } },
  { value: '-exported', label: 'Most invoices exported', sort: { by: 'exported', desc: true } },
  { value: '-excluded', label: 'Most left out', sort: { by: 'excluded', desc: true } },
];

export const exportSortValue = (s: ExportSort): string => `${s.desc ? '-' : ''}${s.by}`;
export function exportSortFrom(value: string): ExportSort {
  const desc = value.startsWith('-');
  const by = (desc ? value.slice(1) : value) as ExportSortColumn;
  return ['created', 'exported', 'excluded'].includes(by) ? { by, desc } : DEFAULT_EXPORT_FILTER.sort;
}

/** Whether there is something to look at before importing (the badge in the list says how many). */
export const needsAction = (e: ExportRecord): boolean => readinessHeadline(readiness(e.summary)).state === 'act';

export function hasChip(e: ExportRecord, c: ExportChip, downloaded: ReadonlySet<string>): boolean {
  switch (c) {
    case 'all':
      return true;
    case 'ready':
      return e.exported > 0 && !needsAction(e);
    case 'act':
      return needsAction(e);
    case 'left_out':
      return e.excluded > 0;
    case 'not_downloaded':
      return e.exported > 0 && !downloaded.has(e.id);
  }
}

/** What the search looks in: the files left out, and the ledgers, parties and other masters the export uses. */
function searchText(e: ExportRecord): string {
  const s = e.summary;
  return [...s.excluded.map((x) => x.name), ...Object.values(s.masters ?? {}).flat()].join(' ');
}

function matchesRest(e: ExportRecord, f: ExportFilter, now: Date): boolean {
  if (f.q.trim() && !matches(searchText(e), f.q)) return false;
  return createdWithin(e.created_at, f.created, now);
}

/** How many exports each chip would show, with the search and period applied. */
export function exportCounts(
  exports: readonly ExportRecord[],
  f: ExportFilter,
  downloaded: ReadonlySet<string>,
  now: Date = new Date(),
): Record<ExportChip, number> {
  const rest = exports.filter((e) => matchesRest(e, f, now));
  const out = {} as Record<ExportChip, number>;
  for (const c of EXPORT_CHIPS) out[c.value] = rest.filter((e) => hasChip(e, c.value, downloaded)).length;
  return out;
}

function compare(a: ExportRecord, b: ExportRecord, by: ExportSortColumn): number {
  switch (by) {
    case 'created':
      return Date.parse(a.created_at) - Date.parse(b.created_at);
    case 'exported':
      return a.exported - b.exported;
    case 'excluded':
      return a.excluded - b.excluded;
  }
}

/** The exports to show, in order. Ties go newest first. */
export function filterExports(
  exports: readonly ExportRecord[],
  f: ExportFilter,
  downloaded: ReadonlySet<string>,
  now: Date = new Date(),
): ExportRecord[] {
  const shown = exports.filter((e) => matchesRest(e, f, now) && hasChip(e, f.chip, downloaded));
  const dir = f.sort.desc ? -1 : 1;
  return shown.sort((a, b) => dir * compare(a, b, f.sort.by) || compare(b, a, 'created') || a.id.localeCompare(b.id));
}

export const isExportFiltered = (f: ExportFilter): boolean => !!f.q.trim() || f.created !== 'any' || f.chip !== 'all';

/** Clicking a column heading: the same column turns the order round; another starts biggest or newest first. */
export function toggleExportSort(current: ExportSort, by: ExportSortColumn): ExportSort {
  return current.by === by ? { by, desc: !current.desc } : { by, desc: true };
}
