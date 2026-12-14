/**
 * The audit log's filters, turned into the service's query (pure, unit-tested). The log can be long and is read a
 * page at a time, so filtering and order are done by the service, over the whole log.
 */
import { todayIso } from './calendar';
import { parseUserDate } from './format';

export type AuditPeriod = 'any' | 'today' | '7' | '30' | 'dates';
export type AuditOrder = 'newest' | 'oldest';

export interface AuditFilter {
  q: string;
  /** An action prefix from ACTION_GROUPS ('' everything). */
  area: string;
  /** A username as recorded in the log ('' anyone). */
  user: string;
  period: AuditPeriod;
  /** DD-MM-YYYY, used when period is 'dates'. */
  from: string;
  to: string;
  order: AuditOrder;
}

export const DEFAULT_AUDIT_FILTER: AuditFilter = {
  q: '',
  area: '',
  user: '',
  period: 'any',
  from: '',
  to: '',
  order: 'newest',
};

export const AUDIT_PERIODS: { value: AuditPeriod; label: string }[] = [
  { value: 'any', label: 'Any time' },
  { value: 'today', label: 'Today' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
  { value: 'dates', label: 'Choose dates…' },
];

export const AUDIT_ORDERS: { value: AuditOrder; label: string }[] = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
];

export interface AuditQuery {
  action?: string;
  user?: string;
  q?: string;
  date_from?: string;
  date_to?: string;
  order: AuditOrder;
}

/** ``iso`` moved by some days (YYYY-MM-DD). */
function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

/** The service query for a filter, or the problem with the dates. Days are Indian days, today included. */
export function auditQuery(f: AuditFilter, now: Date = new Date()): { query: AuditQuery } | { error: string } {
  const query: AuditQuery = { order: f.order };
  if (f.area) query.action = f.area;
  if (f.user) query.user = f.user;
  if (f.q.trim()) query.q = f.q.trim().slice(0, 100);
  const today = todayIso(now);
  if (f.period === 'today') {
    query.date_from = query.date_to = today;
  } else if (f.period === '7' || f.period === '30') {
    query.date_from = addDays(today, 1 - Number(f.period));
  } else if (f.period === 'dates') {
    const from = f.from.trim() ? parseUserDate(f.from) : null;
    const to = f.to.trim() ? parseUserDate(f.to) : null;
    if ((f.from.trim() && !from) || (f.to.trim() && !to)) return { error: 'Enter dates as DD-MM-YYYY.' };
    if (from && to && from > to) return { error: 'The "from" date is after the "to" date.' };
    if (from) query.date_from = from;
    if (to) query.date_to = to;
  }
  return { query };
}

export const isAuditFiltered = (f: AuditFilter): boolean =>
  !!f.q.trim() || !!f.area || !!f.user || (f.period !== 'any' && (f.period !== 'dates' || !!f.from.trim() || !!f.to.trim()));
