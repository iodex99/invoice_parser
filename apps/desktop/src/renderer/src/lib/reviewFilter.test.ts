import type { Field, FieldStatus, Issue, LineItem } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { issuesByPath } from './fields';
import {
  DEFAULT_LINE_FILTER,
  fieldShown,
  filterIssues,
  filterLines,
  isLineFiltered,
  issueCounts,
  lineHasProblem,
  toPaise,
} from './reviewFilter';

const issue = (severity: Issue['severity'], message: string, fields: string[] = []): Issue => ({
  code: message,
  severity,
  message,
  fields,
  expected: null,
  actual: null,
});

const field = (value: string | null, status: FieldStatus = 'ok', user_value: string | null = null): Field<string> =>
  ({ value, user_value, status, raw: value, evidence: null, messages: [], candidates: [] }) as unknown as Field<string>;

const line = (index: number, description: string, taxable: string | null, statuses: Partial<Record<string, FieldStatus>> = {}): LineItem => {
  const keys = ['description', 'product_code', 'hsn_sac', 'quantity', 'uom', 'rate', 'gross_amount', 'discount',
    'taxable_value', 'gst_rate', 'cgst', 'sgst', 'utgst', 'igst', 'cess', 'line_total'];
  const item = Object.fromEntries(keys.map((k) => [k, field(null, statuses[k] ?? 'ok')])) as unknown as LineItem;
  item.index = index;
  item.description = field(description, statuses.description ?? 'ok');
  item.hsn_sac = field(index === 2 ? '998599' : '85171300');
  item.taxable_value = field(taxable, statuses.taxable_value ?? 'ok');
  item.page = 1;
  item.bbox = null;
  return item;
};

describe('review: issues', () => {
  const issues = [issue('info', 'note'), issue('error', 'totals'), issue('warning', 'rate'), issue('error', 'gstin')];

  it('counts by severity and filters', () => {
    expect(issueCounts(issues)).toEqual({ all: 4, error: 2, warning: 1, info: 1 });
    expect(filterIssues(issues, 'error', 'found').map((i) => i.message)).toEqual(['totals', 'gstin']);
  });

  it('orders most serious first or as found', () => {
    expect(filterIssues(issues, 'all', 'serious').map((i) => i.message)).toEqual(['totals', 'gstin', 'rate', 'note']);
    expect(filterIssues(issues, 'all', 'found').map((i) => i.message)).toEqual(['note', 'totals', 'rate', 'gstin']);
  });
});

describe('review: fields', () => {
  const main = { key: 'invoice_number', label: 'Invoice number' };
  const extra = { key: 'po_number', label: 'PO number', secondary: true };

  it('shows the usual fields, only those needing a look, or every field', () => {
    expect(fieldShown(extra, 'Invoice', null, [], false, 'usual', '')).toBe(false);
    expect(fieldShown(extra, 'Invoice', 'PO-1', [], false, 'usual', '')).toBe(true);
    expect(fieldShown(extra, 'Invoice', null, [issue('warning', 'x')], true, 'usual', '')).toBe(true);
    expect(fieldShown(main, 'Invoice', null, [], false, 'usual', '')).toBe(true);
    expect(fieldShown(main, 'Invoice', 'INV-1', [], false, 'look', '')).toBe(false);
    expect(fieldShown(main, 'Invoice', null, [], true, 'look', '')).toBe(true);
    expect(fieldShown(extra, 'Invoice', null, [], false, 'all', '')).toBe(true);
  });

  it('finds fields by their label or group', () => {
    expect(fieldShown(main, 'Invoice', 'INV-1', [], false, 'usual', 'number')).toBe(true);
    expect(fieldShown(main, 'Invoice', 'INV-1', [], false, 'usual', 'gstin')).toBe(false);
    expect(fieldShown(main, 'Invoice', 'INV-1', [], false, 'all', 'INVOICE num')).toBe(true);
  });
});

describe('review: line items', () => {
  const items = [
    line(1, 'Smartphone 6.5 inch', '56,250.00'),
    line(2, 'Courier charges', '450.5', { taxable_value: 'uncertain' }),
    line(3, 'Wired earphones', null),
    line(4, 'Adapter', '3000'),
  ];
  const map = issuesByPath([issue('warning', 'qty', ['items.3.quantity']), issue('info', 'note', ['items.0'])]);
  // what the N key would visit: line 2's uncertain amount and line 4's quantity
  const attention = new Set(['items.1.taxable_value', 'items.3.quantity']);
  const lines = items.map((item, i) => ({ item, i }));
  const order = (part: Partial<typeof DEFAULT_LINE_FILTER>, keep: number | null = null): number[] =>
    filterLines(lines, map, attention, { ...DEFAULT_LINE_FILTER, ...part }, keep).map((l) => l.i);

  it('reads amounts in paise without floating point', () => {
    expect(toPaise('56,250.00')).toBe(5_625_000);
    expect(toPaise('450.5')).toBe(45_050);
    expect(toPaise('-12')).toBe(-1200);
    expect(toPaise('1.239')).toBe(123);
    expect(toPaise('abc')).toBeNull();
    expect(toPaise(null)).toBeNull();
  });

  it('keeps invoice order by default and sorts by amount or description', () => {
    expect(order({})).toEqual([0, 1, 2, 3]);
    expect(order({ sort: 'amount_desc' })).toEqual([0, 3, 1, 2]);
    expect(order({ sort: 'amount_asc' })).toEqual([1, 3, 0, 2]); // no amount: last either way
    expect(order({ sort: 'description' })).toEqual([3, 1, 0, 2]);
  });

  it('finds lines and shows only those needing a look', () => {
    expect(order({ q: 'phone' })).toEqual([0, 2]);
    expect(order({ q: '998599' })).toEqual([1]);
    expect(lineHasProblem(1, map, attention)).toBe(true);
    expect(lineHasProblem(3, map, attention)).toBe(true);
    expect(lineHasProblem(0, map, attention)).toBe(false); // a note is not a problem
    expect(order({ problems: true })).toEqual([1, 3]);
    expect(order({ problems: true }, 2)).toEqual([1, 2, 3]); // the line being edited stays
    expect(order({ q: 'zzz' }, 0)).toEqual([0]);
    expect(isLineFiltered({ ...DEFAULT_LINE_FILTER, sort: 'description' })).toBe(false);
    expect(isLineFiltered({ ...DEFAULT_LINE_FILTER, problems: true })).toBe(true);
  });
});
