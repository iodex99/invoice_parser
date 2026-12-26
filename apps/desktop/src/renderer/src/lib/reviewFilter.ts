/**
 * Filters and sorting on the review screen: which issues, which fields and which line items are shown, and in what
 * order (pure, unit-tested). They only change what is shown: nothing here edits a value.
 */
import type { Issue, LineItem, Severity } from '@invoice-parser/shared-types';
import { matches } from './access';
import { effectiveValue, sortIssues, type FieldDef } from './fields';

// ------------------------------------------------------------------------------------------ issues
export type IssueSeverityFilter = 'all' | Severity;
export type IssueOrder = 'serious' | 'found';

export const ISSUE_FILTERS: { value: IssueSeverityFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'error', label: 'Must fix' },
  { value: 'warning', label: 'Check' },
  { value: 'info', label: 'Notes' },
];

export const ISSUE_ORDERS: { value: IssueOrder; label: string }[] = [
  { value: 'serious', label: 'Most serious first' },
  { value: 'found', label: 'As found' },
];

export function issueCounts(issues: readonly Issue[]): Record<IssueSeverityFilter, number> {
  const out = { all: issues.length, error: 0, warning: 0, info: 0 };
  for (const i of issues) out[i.severity] += 1;
  return out;
}

/** `issues` in the order the engine reported them. */
export function filterIssues(issues: readonly Issue[], severity: IssueSeverityFilter, order: IssueOrder): Issue[] {
  const shown = issues.filter((i) => severity === 'all' || i.severity === severity);
  return order === 'serious' ? sortIssues(shown) : shown;
}

// ------------------------------------------------------------------------------------------ fields
/**
 * usual: filled in or flagged (and every main field); look: only what needs a look, the same fields the N key
 * visits (`attentionPaths`); all: every field.
 */
export type FieldShow = 'usual' | 'look' | 'all';

export const FIELD_SHOWS: { value: FieldShow; label: string }[] = [
  { value: 'usual', label: 'Fields in use' },
  { value: 'look', label: 'Only what needs a look' },
  { value: 'all', label: 'Every field' },
];

/** `look`: the field needs a look (or is the one being edited, which must not vanish while typing). */
export function fieldShown(
  def: FieldDef,
  groupTitle: string,
  value: unknown,
  issues: readonly Issue[],
  look: boolean,
  show: FieldShow,
  q: string,
): boolean {
  if (q.trim() && !matches(`${def.label} ${groupTitle}`, q)) return false;
  if (show === 'all') return true;
  if (show === 'look') return look;
  if (!def.secondary || issues.length) return true;
  if (Array.isArray(value)) return value.length > 0;
  return value !== null && value !== undefined && value !== '';
}

// ------------------------------------------------------------------------------------------ line items
export type LineSort = 'invoice' | 'amount_desc' | 'amount_asc' | 'description';

export const LINE_SORTS: { value: LineSort; label: string }[] = [
  { value: 'invoice', label: 'Invoice order' },
  { value: 'amount_desc', label: 'Taxable value, highest first' },
  { value: 'amount_asc', label: 'Taxable value, lowest first' },
  { value: 'description', label: 'Description A to Z' },
];

export interface LineFilter {
  q: string;
  problems: boolean;
  sort: LineSort;
}

export const DEFAULT_LINE_FILTER: LineFilter = { q: '', problems: false, sort: 'invoice' };

export const isLineFiltered = (f: LineFilter): boolean => !!f.q.trim() || f.problems;

/** A decimal amount ("1,234.5", "-12") in whole paise, read from its digits (no floating point); null when it is
 * not a plain amount. Only used to order lines. */
export function toPaise(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^\s*(-)?(\d+)(?:\.(\d{0,2})\d*)?\s*$/.exec(v.replaceAll(',', ''));
  if (!m) return null;
  const paise = Number.parseInt(m[2]!, 10) * 100 + Number.parseInt((m[3] ?? '').padEnd(2, '0'), 10);
  return m[1] ? -paise : paise;
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
const text = (item: LineItem, key: 'description' | 'hsn_sac' | 'uom'): string => {
  const v = effectiveValue(item[key]);
  return v === null || v === undefined ? '' : String(v);
};

/** Whether a line needs a look: an error or warning on the line, or a cell the N key would visit. */
export function lineHasProblem(i: number, issueMap: Map<string, Issue[]>, attention: ReadonlySet<string>): boolean {
  if (issueMap.get(`items.${i}`)?.some((x) => x.severity !== 'info')) return true;
  const prefix = `items.${i}.`;
  for (const p of attention) if (p.startsWith(prefix)) return true;
  return false;
}

/** The lines to show (each with its index in the invoice, which edits keep using), in the chosen order. */
export function filterLines(
  lines: readonly { item: LineItem; i: number }[],
  issueMap: Map<string, Issue[]>,
  attention: ReadonlySet<string>,
  f: LineFilter,
  /** A line kept whatever the filters: the one being edited. */
  keep: number | null = null,
): { item: LineItem; i: number }[] {
  const shown = lines.filter(({ item, i }) => {
    if (i === keep) return true;
    if (f.problems && !lineHasProblem(i, issueMap, attention)) return false;
    return !f.q.trim() || matches(`${text(item, 'description')} ${text(item, 'hsn_sac')} ${text(item, 'uom')}`, f.q);
  });
  if (f.sort === 'invoice') return shown;
  const amount = (l: { item: LineItem }): number | null => toPaise(effectiveValue(l.item.taxable_value));
  return shown.sort((a, b) => {
    if (f.sort === 'description') return collator.compare(text(a.item, 'description'), text(b.item, 'description')) || a.i - b.i;
    const x = amount(a);
    const y = amount(b);
    if (x === null || y === null) return x === y ? a.i - b.i : x === null ? 1 : -1; // lines without an amount go last
    return (f.sort === 'amount_desc' ? y - x : x - y) || a.i - b.i;
  });
}
