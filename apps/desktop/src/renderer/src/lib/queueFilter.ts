/**
 * The document queue's extra filters (invoice date period, voucher type, possible duplicates) and its sort, turned
 * into the service's query (pure, unit-tested). The queue is read a page at a time, so the service filters.
 */
import type { DocumentSort, VoucherCategory } from '@invoice-parser/shared-types';
import { todayIso } from './calendar';
import { parseUserDate } from './format';

export type InvoicePeriod =
  | 'any'
  | 'this_month'
  | 'last_month'
  | 'this_quarter'
  | 'last_quarter'
  | 'this_fy'
  | 'last_fy'
  | 'dates';

export const INVOICE_PERIODS: { value: InvoicePeriod; label: string }[] = [
  { value: 'any', label: 'Any date' },
  { value: 'this_month', label: 'This month' },
  { value: 'last_month', label: 'Last month' },
  { value: 'this_quarter', label: 'This quarter' },
  { value: 'last_quarter', label: 'Last quarter' },
  { value: 'this_fy', label: 'This financial year' },
  { value: 'last_fy', label: 'Last financial year' },
  { value: 'dates', label: 'Choose dates…' },
];

export const VOUCHER_TYPES: { value: VoucherCategory; label: string }[] = [
  { value: 'purchase', label: 'Purchase' },
  { value: 'sales', label: 'Sales' },
  { value: 'credit_note', label: 'Credit note' },
  { value: 'debit_note', label: 'Debit note' },
];

const pad = (n: number): string => String(n).padStart(2, '0');
const iso = (y: number, m: number, d: number): string => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
};
/** The first and last day of the months [m, m + count) of year y (months may run past December). */
const months = (y: number, m: number, count: number): { from: string; to: string } => ({
  from: iso(y, m, 1),
  to: iso(y, m + count, 0),
});

/**
 * The invoice dates a period covers, in India: quarters and financial years run April to March. Chosen dates are
 * DD-MM-YYYY; either end may be left empty.
 */
export function invoiceRange(
  period: InvoicePeriod,
  from: string,
  to: string,
  now: Date = new Date(),
): { range: { date_from?: string; date_to?: string } } | { error: string } {
  const [y, m] = todayIso(now).split('-').map(Number) as [number, number];
  // months since April of the financial year that today falls in
  const fyStart = m >= 4 ? y : y - 1;
  const quarterStart = m - ((m - 4 + 12) % 3); // April, July, October or January
  const pick = (r: { from: string; to: string }): { range: { date_from: string; date_to: string } } => ({
    range: { date_from: r.from, date_to: r.to },
  });
  switch (period) {
    case 'any':
      return { range: {} };
    case 'this_month':
      return pick(months(y, m, 1));
    case 'last_month':
      return pick(months(y, m - 1, 1));
    case 'this_quarter':
      return pick(months(y, quarterStart, 3));
    case 'last_quarter':
      return pick(months(y, quarterStart - 3, 3));
    case 'this_fy':
      return pick(months(fyStart, 4, 12));
    case 'last_fy':
      return pick(months(fyStart - 1, 4, 12));
    case 'dates': {
      const f = from.trim() ? parseUserDate(from) : null;
      const t = to.trim() ? parseUserDate(to) : null;
      if ((from.trim() && !f) || (to.trim() && !t)) return { error: 'Enter dates as DD-MM-YYYY.' };
      if (f && t && f > t) return { error: 'The "from" date is after the "to" date.' };
      return { range: { ...(f ? { date_from: f } : {}), ...(t ? { date_to: t } : {}) } };
    }
  }
}

export interface QueueSort {
  sort: DocumentSort;
  order: 'asc' | 'desc';
}

const COLUMNS: DocumentSort[] = ['created', 'invoice_date', 'total', 'status', 'name'];

/** "invoice_date-desc" → the sort; anything else is the default, oldest upload first. */
export function parseQueueSort(value: string | undefined): QueueSort {
  const [sort, order] = (value ?? '').split('-') as [DocumentSort, string];
  return COLUMNS.includes(sort) && (order === 'asc' || order === 'desc') ? { sort, order } : { sort: 'created', order: 'asc' };
}

export const queueSortValue = (s: QueueSort): string => `${s.sort}-${s.order}`;

/** Clicking a column heading: the same column turns the order round; dates and totals start newest or highest. */
export function toggleQueueSort(current: QueueSort, by: DocumentSort): QueueSort {
  if (current.sort === by) return { sort: by, order: current.order === 'asc' ? 'desc' : 'asc' };
  return { sort: by, order: by === 'invoice_date' || by === 'total' ? 'desc' : 'asc' };
}

export function ariaQueueSort(current: QueueSort, by: DocumentSort): 'ascending' | 'descending' | 'none' {
  if (current.sort !== by) return 'none';
  return current.order === 'asc' ? 'ascending' : 'descending';
}

export interface QueueExtras {
  q?: string;
  batchId?: string;
  period?: string;
  from?: string;
  to?: string;
  type?: string[];
  dup?: boolean;
}

/** What narrows the list besides the status chips (those have their own counts): "search, invoice date". */
export function queueFiltersOn(r: QueueExtras): string[] {
  const dates = r.period === 'dates' ? !!(r.from?.trim() || r.to?.trim()) : !!r.period && r.period !== 'any';
  return [
    ...(r.q?.trim() ? ['search'] : []),
    ...(r.batchId ? ['upload'] : []),
    ...(dates ? ['invoice date'] : []),
    ...(r.type?.length ? ['type'] : []),
    ...(r.dup ? ['possible duplicates'] : []),
  ];
}

export const isQueueFiltered = (r: QueueExtras): boolean => queueFiltersOn(r).length > 0;

const plain = (name: string | null | undefined): string => (name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Whose invoice it is: the supplier or customer, not the client company whose books these are. Null when neither
 * name was read.
 */
export function otherParty(
  d: { supplier: string | null; buyer: string | null; category: VoucherCategory | null },
  company: string | undefined,
): string | null {
  const own = plain(company);
  if (own && d.supplier && plain(d.supplier) === own) return d.buyer ?? null;
  if (own && d.buyer && plain(d.buyer) === own) return d.supplier ?? null;
  return d.category === 'sales' ? (d.buyer ?? d.supplier) : (d.supplier ?? d.buyer);
}
