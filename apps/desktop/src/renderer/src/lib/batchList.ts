/** Finding batches in the batch list: search, filters, content counts and sorting (pure, unit-tested). */
import type { Batch, BatchStatus, DocumentStatus } from '@invoice-parser/shared-types';
import { matches } from './access';
import { todayIso } from './calendar';

/** What is in a batch, for the chips. */
export type ContentFilter = 'all' | 'reading' | 'review' | 'problems' | 'empty';
export type CreatedFilter = 'any' | 'today' | '7' | '30';
export type BatchSortColumn = 'name' | 'status' | 'documents' | 'created' | 'review';
export interface BatchSort {
  by: BatchSortColumn;
  desc: boolean;
}

export interface BatchFilter {
  q: string;
  status: 'all' | BatchStatus;
  created: CreatedFilter;
  content: ContentFilter;
  sort: BatchSort;
}

export const DEFAULT_BATCH_FILTER: BatchFilter = {
  q: '',
  status: 'all',
  created: 'any',
  content: 'all',
  sort: { by: 'created', desc: true },
};

export const BATCH_STATUS_LABEL: Record<BatchStatus, string> = {
  open: 'Open',
  paused: 'Paused',
  done: 'Done',
  cancelled: 'Cancelled',
};

export const CREATED_FILTERS: { value: CreatedFilter; label: string }[] = [
  { value: 'any', label: 'Any time' },
  { value: 'today', label: 'Today' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
];

const READING: DocumentStatus[] = ['queued', 'processing'];
const PROBLEMS: DocumentStatus[] = ['failed', 'blocked', 'password_required', 'unsupported'];

export const CONTENT_FILTERS: { value: ContentFilter; label: string; title?: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'reading', label: 'Being read', title: 'Files still queued or being read' },
  { value: 'review', label: 'Needs review', title: 'Invoices waiting for someone to check them' },
  { value: 'problems', label: 'Has problems', title: 'Files that failed, are blocked, need a password or are not supported' },
  { value: 'empty', label: 'No files' },
];

export const BATCH_SORTS: { value: string; label: string; sort: BatchSort }[] = [
  { value: '-created', label: 'Newest first', sort: { by: 'created', desc: true } },
  { value: 'created', label: 'Oldest first', sort: { by: 'created', desc: false } },
  { value: 'name', label: 'Name (A–Z)', sort: { by: 'name', desc: false } },
  { value: '-name', label: 'Name (Z–A)', sort: { by: 'name', desc: true } },
  { value: '-documents', label: 'Most files', sort: { by: 'documents', desc: true } },
  { value: '-review', label: 'Most to review', sort: { by: 'review', desc: true } },
  { value: 'status', label: 'Status (open first)', sort: { by: 'status', desc: false } },
];

export const batchSortValue = (s: BatchSort): string => `${s.desc ? '-' : ''}${s.by}`;
export function batchSortFrom(value: string): BatchSort {
  const desc = value.startsWith('-');
  const by = (desc ? value.slice(1) : value) as BatchSortColumn;
  return ['name', 'status', 'documents', 'created', 'review'].includes(by) ? { by, desc } : DEFAULT_BATCH_FILTER.sort;
}

const count = (b: Batch, statuses: readonly DocumentStatus[]): number =>
  statuses.reduce((n, s) => n + (b.documents_by_status[s] ?? 0), 0);

export function hasContent(b: Batch, c: ContentFilter): boolean {
  switch (c) {
    case 'all':
      return true;
    case 'reading':
      return count(b, READING) > 0;
    case 'review':
      return count(b, ['needs_review']) > 0;
    case 'problems':
      return count(b, PROBLEMS) > 0;
    case 'empty':
      return !b.documents;
  }
}

const DAY = 86_400_000;

/** Whether the batch was made in the period: "Today" is today in India; the others count back from now. */
export function createdWithin(b: Batch, f: CreatedFilter, now: Date): boolean {
  if (f === 'any') return true;
  const at = new Date(b.created_at);
  if (f === 'today') return todayIso(at) === todayIso(now);
  return now.getTime() - at.getTime() <= Number(f) * DAY;
}

/** Search, status and created (not content: the content chips count within these). */
function matchesRest(b: Batch, f: BatchFilter, now: Date): boolean {
  if (f.q.trim() && !matches(b.name, f.q)) return false;
  if (f.status !== 'all' && b.status !== f.status) return false;
  return createdWithin(b, f.created, now);
}

/** How many batches each content chip would show, with the other filters applied. */
export function contentCounts(batches: readonly Batch[], f: BatchFilter, now: Date = new Date()): Record<ContentFilter, number> {
  const rest = batches.filter((b) => matchesRest(b, f, now));
  const out = {} as Record<ContentFilter, number>;
  for (const c of CONTENT_FILTERS) out[c.value] = rest.filter((b) => hasContent(b, c.value)).length;
  return out;
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
const STATUS_ORDER: Record<BatchStatus, number> = { open: 0, paused: 1, done: 2, cancelled: 3 };

function compare(a: Batch, b: Batch, by: BatchSortColumn): number {
  switch (by) {
    case 'name':
      return collator.compare(a.name, b.name);
    case 'status':
      return STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
    case 'documents':
      return a.documents - b.documents;
    case 'review':
      return count(a, ['needs_review']) - count(b, ['needs_review']);
    case 'created':
      return Date.parse(a.created_at) - Date.parse(b.created_at);
  }
}

/** The batches to show, in order. Ties go newest first, so the list never jumps about. */
export function filterBatches(batches: readonly Batch[], f: BatchFilter, now: Date = new Date()): Batch[] {
  const shown = batches.filter((b) => matchesRest(b, f, now) && hasContent(b, f.content));
  const dir = f.sort.desc ? -1 : 1;
  return shown.sort((a, b) => dir * compare(a, b, f.sort.by) || compare(b, a, 'created') || a.id.localeCompare(b.id));
}

export const isBatchFiltered = (f: BatchFilter): boolean =>
  !!f.q.trim() || f.status !== 'all' || f.created !== 'any' || f.content !== 'all';

/** Clicking a column heading: the same column turns the order round; dates and counts start biggest first. */
export function toggleBatchSort(current: BatchSort, by: BatchSortColumn): BatchSort {
  if (current.by === by) return { by, desc: !current.desc };
  return { by, desc: by === 'created' || by === 'documents' || by === 'review' };
}
