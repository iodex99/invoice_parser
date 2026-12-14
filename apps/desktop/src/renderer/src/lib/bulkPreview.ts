/** The rows read from a bulk-user file: search, ready or to fix, and order (pure, unit-tested). */
import type { ImportedPerson } from '@invoice-parser/shared-types';
import { matches } from './access';

export type RowState = 'all' | 'ready' | 'fix';
export type RowOrder = 'row' | 'name' | 'username' | 'role';

export interface RowFilter {
  q: string;
  state: RowState;
  order: RowOrder;
}

export const DEFAULT_ROW_FILTER: RowFilter = { q: '', state: 'all', order: 'row' };

export const ROW_STATES: { value: RowState; label: string }[] = [
  { value: 'all', label: 'All rows' },
  { value: 'fix', label: 'To fix' },
  { value: 'ready', label: 'Ready' },
];

export const ROW_ORDERS: { value: RowOrder; label: string }[] = [
  { value: 'row', label: 'File order' },
  { value: 'name', label: 'Full name A to Z' },
  { value: 'username', label: 'Username A to Z' },
  { value: 'role', label: 'Role' },
];

export const isRowFiltered = (f: RowFilter): boolean => !!f.q.trim() || f.state !== 'all';

const ready = (p: ImportedPerson): boolean => p.problems.length === 0;
const found = (p: ImportedPerson, q: string): boolean =>
  !q.trim() || matches(`${p.username} ${p.display_name} ${p.problems.join(' ')}`, q);

/** Chip counts, within the search. */
export function rowCounts(people: readonly ImportedPerson[], q: string): Record<RowState, number> {
  const rest = people.filter((p) => found(p, q));
  return { all: rest.length, ready: rest.filter(ready).length, fix: rest.filter((p) => !ready(p)).length };
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
const roleRank = (p: ImportedPerson): number => (p.role === 'firm_admin' ? 0 : p.role ? 1 : 2);

/** The rows to show, each with its position in the file (ties keep the file order). */
export function filterRows(people: readonly ImportedPerson[], f: RowFilter): { p: ImportedPerson; i: number }[] {
  const shown = people
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => found(p, f.q) && (f.state === 'all' || (f.state === 'ready') === ready(p)));
  const by = (a: ImportedPerson, b: ImportedPerson): number => {
    switch (f.order) {
      case 'name':
        return collator.compare(a.display_name, b.display_name);
      case 'username':
        return collator.compare(a.username, b.username);
      case 'role':
        return roleRank(a) - roleRank(b);
      default:
        return 0;
    }
  };
  return shown.sort((a, b) => by(a.p, b.p) || a.i - b.i);
}
