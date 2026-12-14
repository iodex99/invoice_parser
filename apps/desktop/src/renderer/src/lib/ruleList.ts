/** Finding learned corrections: search, filters, counts and sorting (pure, unit-tested). */
import type { LearnedRule } from '@invoice-parser/shared-types';
import { matches } from './access';
import { createdWithin, type CreatedFilter } from './period';

export { CREATED_FILTERS, type CreatedFilter } from './period';

export const RULE_FIELD: Record<string, string> = {
  'supplier.legal_name': 'Supplier name',
  'supplier.trade_name': 'Supplier trade name',
  'supplier.state': 'Supplier state',
  'supplier.pincode': 'Supplier PIN',
  'buyer.legal_name': 'Buyer name',
  'buyer.trade_name': 'Buyer trade name',
  'buyer.state': 'Buyer state',
  'buyer.pincode': 'Buyer PIN',
  'items.hsn_sac': 'Item HSN/SAC',
  'items.uom': 'Item unit',
};

export const fieldLabel = (field: string): string => (Object.hasOwn(RULE_FIELD, field) ? RULE_FIELD[field]! : field);

export type RuleState = 'active' | 'off' | 'all';
export type RuleSortColumn = 'created' | 'confirmations' | 'supplier' | 'field';
export interface RuleSort {
  by: RuleSortColumn;
  desc: boolean;
}

export interface RuleFilter {
  q: string;
  state: RuleState;
  /** '' every supplier; otherwise a GSTIN. */
  supplier: string;
  /** '' every field; otherwise a field key. */
  field: string;
  created: CreatedFilter;
  sort: RuleSort;
}

export const DEFAULT_RULE_FILTER: RuleFilter = {
  q: '',
  state: 'active',
  supplier: '',
  field: '',
  created: 'any',
  sort: { by: 'created', desc: true },
};

export const RULE_STATES: { value: RuleState; label: string; title?: string }[] = [
  { value: 'active', label: 'In use', title: 'Applied to new invoices that read the same as before' },
  { value: 'off', label: 'Switched off', title: 'No longer applied; kept for the record' },
  { value: 'all', label: 'All' },
];

export const RULE_SORTS: { value: string; label: string; sort: RuleSort }[] = [
  { value: '-created', label: 'Newest first', sort: { by: 'created', desc: true } },
  { value: 'created', label: 'Oldest first', sort: { by: 'created', desc: false } },
  { value: '-confirmations', label: 'Most confirmed', sort: { by: 'confirmations', desc: true } },
  { value: 'confirmations', label: 'Least confirmed', sort: { by: 'confirmations', desc: false } },
  { value: 'supplier', label: 'Supplier GSTIN', sort: { by: 'supplier', desc: false } },
  { value: 'field', label: 'Field', sort: { by: 'field', desc: false } },
];

export const ruleSortValue = (s: RuleSort): string => `${s.desc ? '-' : ''}${s.by}`;
export function ruleSortFrom(value: string): RuleSort {
  const desc = value.startsWith('-');
  const by = (desc ? value.slice(1) : value) as RuleSortColumn;
  return ['created', 'confirmations', 'supplier', 'field'].includes(by) ? { by, desc } : DEFAULT_RULE_FILTER.sort;
}

const hasState = (r: LearnedRule, s: RuleState): boolean => s === 'all' || r.active === (s === 'active');

/** Search, supplier, field and period (not in use / switched off: those chips count within these). */
function matchesRest(r: LearnedRule, f: RuleFilter, now: Date): boolean {
  if (f.q.trim() && !matches(`${r.supplier_gstin} ${fieldLabel(r.field)} ${r.original} ${r.value}`, f.q)) return false;
  if (f.supplier && r.supplier_gstin !== f.supplier) return false;
  if (f.field && r.field !== f.field) return false;
  return createdWithin(r.created_at, f.created, now);
}

export function stateCounts(rules: readonly LearnedRule[], f: RuleFilter, now: Date = new Date()): Record<RuleState, number> {
  const rest = rules.filter((r) => matchesRest(r, f, now));
  const out = {} as Record<RuleState, number>;
  for (const s of RULE_STATES) out[s.value] = rest.filter((r) => hasState(r, s.value)).length;
  return out;
}

/** The suppliers and fields in the list, for the dropdowns: [value, how many]. */
export function choices(rules: readonly LearnedRule[], key: 'supplier_gstin' | 'field'): [string, number][] {
  const n = new Map<string, number>();
  for (const r of rules) n.set(r[key], (n.get(r[key]) ?? 0) + 1);
  const label = (v: string): string => (key === 'field' ? fieldLabel(v) : v);
  return [...n.entries()].sort((a, b) => collator.compare(label(a[0]), label(b[0])));
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });

function compare(a: LearnedRule, b: LearnedRule, by: RuleSortColumn): number {
  switch (by) {
    case 'created':
      return Date.parse(a.created_at) - Date.parse(b.created_at);
    case 'confirmations':
      return a.confirmations - b.confirmations;
    case 'supplier':
      return collator.compare(a.supplier_gstin, b.supplier_gstin);
    case 'field':
      return collator.compare(fieldLabel(a.field), fieldLabel(b.field));
  }
}

/** The rules to show, in order. Ties go newest first. */
export function filterRules(rules: readonly LearnedRule[], f: RuleFilter, now: Date = new Date()): LearnedRule[] {
  const shown = rules.filter((r) => matchesRest(r, f, now) && hasState(r, f.state));
  const dir = f.sort.desc ? -1 : 1;
  return shown.sort((a, b) => dir * compare(a, b, f.sort.by) || compare(b, a, 'created') || a.id.localeCompare(b.id));
}

/** Anything besides the default "In use" view. */
export const isRuleFiltered = (f: RuleFilter): boolean =>
  !!f.q.trim() || f.state !== 'active' || !!f.supplier || !!f.field || f.created !== 'any';

/** Clicking a column heading: the same column turns the order round; dates and counts start newest or highest. */
export function toggleRuleSort(current: RuleSort, by: RuleSortColumn): RuleSort {
  if (current.by === by) return { by, desc: !current.desc };
  return { by, desc: by === 'created' || by === 'confirmations' };
}
