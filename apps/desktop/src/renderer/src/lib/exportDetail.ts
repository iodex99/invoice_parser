/** Finding things in one export's details: the masters it uses and the invoices left out (pure, unit-tested). */
import { matches } from './access';
import { orderedKinds } from './exportReadiness';

export type NameOrder = 'listed' | 'az';

export const NAME_ORDERS: { value: NameOrder; label: string }[] = [
  { value: 'listed', label: 'As listed' },
  { value: 'az', label: 'A to Z' },
];

export interface MasterFilter {
  q: string;
  /** '' every kind. */
  kind: string;
  /** Only the masters not found in the company's Tally masters. */
  missingOnly: boolean;
  order: NameOrder;
}

export const DEFAULT_MASTER_FILTER: MasterFilter = { q: '', kind: '', missingOnly: false, order: 'listed' };

export const isMasterFiltered = (f: MasterFilter): boolean => !!f.q.trim() || !!f.kind || f.missingOnly;

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });

/**
 * The masters to show, kind by kind in the order Tally needs them created (the kinds keep that order whatever the
 * sort); kinds with nothing left are dropped.
 */
export function filterMasters(
  masters: Record<string, string[]>,
  missing: Record<string, string[]>,
  f: MasterFilter,
): [string, string[]][] {
  const out: [string, string[]][] = [];
  for (const kind of orderedKinds(masters)) {
    if (f.kind && kind !== f.kind) continue;
    const absent = new Set(missing[kind] ?? []);
    const names = (masters[kind] ?? []).filter((n) => (!f.missingOnly || absent.has(n)) && (!f.q.trim() || matches(n, f.q)));
    if (!names.length) continue;
    out.push([kind, f.order === 'az' ? [...names].sort(collator.compare) : names]);
  }
  return out;
}

export interface LeftOut {
  document_id: string;
  name: string;
  reasons: string[];
}

export type LeftOutOrder = 'listed' | 'name' | 'reason';

export const LEFT_OUT_ORDERS: { value: LeftOutOrder; label: string }[] = [
  { value: 'listed', label: 'As listed' },
  { value: 'name', label: 'File name A to Z' },
  { value: 'reason', label: 'Grouped by reason' },
];

/** Invoices left out of the file, found by file name or reason. */
export function filterLeftOut(list: readonly LeftOut[], q: string, order: LeftOutOrder): LeftOut[] {
  const shown = list.filter((x) => !q.trim() || matches(`${x.name} ${x.reasons.join(' ')}`, q));
  if (order === 'name') return [...shown].sort((a, b) => collator.compare(a.name, b.name));
  if (order === 'reason') {
    return [...shown].sort((a, b) => collator.compare(a.reasons[0] ?? '', b.reasons[0] ?? '') || collator.compare(a.name, b.name));
  }
  return shown;
}
