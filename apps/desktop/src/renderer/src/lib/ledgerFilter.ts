/** Finding a name in the company's ledger names form: search, filled-in or standard, and order (pure, unit-tested). */
import { matches } from './access';

export type LedgerShow = 'all' | 'filled' | 'standard';
export type LedgerOrder = 'form' | 'az';

export interface LedgerFilter {
  q: string;
  show: LedgerShow;
  order: LedgerOrder;
}

export const DEFAULT_LEDGER_FILTER: LedgerFilter = { q: '', show: 'all', order: 'form' };

export const LEDGER_SHOWS: { value: LedgerShow; label: string }[] = [
  { value: 'all', label: 'Every name' },
  { value: 'filled', label: 'Filled in' },
  { value: 'standard', label: 'Using the standard name' },
];

export const LEDGER_ORDERS: { value: LedgerOrder; label: string }[] = [
  { value: 'form', label: 'As in the form' },
  { value: 'az', label: 'A to Z' },
];

/** Search or show narrow the form (the order alone does not). */
export const isLedgerFiltered = (f: LedgerFilter): boolean => !!f.q.trim() || f.show !== 'all';

/** Whether a name box is shown: every word in its label, its value, its standard name or its group's title. */
export function ledgerFieldShown(
  label: string,
  value: string,
  placeholder: string,
  group: string,
  f: LedgerFilter,
): boolean {
  const filled = !!value.trim();
  if (f.show === 'filled' && !filled) return false;
  if (f.show === 'standard' && filled) return false;
  return !f.q.trim() || matches(`${label} ${value} ${placeholder} ${group}`, f.q);
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });

/** The boxes of one group in the chosen order. */
export function orderLedgerFields<T extends { label: string }>(fields: readonly T[], order: LedgerOrder): T[] {
  return order === 'az' ? [...fields].sort((a, b) => collator.compare(a.label, b.label)) : [...fields];
}
