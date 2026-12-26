import type { ExtractedInvoice, Field, Issue } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  attentionPaths,
  bboxStyle,
  effectiveMethod,
  effectiveValue,
  evidenceBoxes,
  fieldOrder,
  fromEditText,
  getAtPath,
  getField,
  isEditablePath,
  isVisible,
  issuesByPath,
  issuesFor,
  issueTarget,
  kindOf,
  nextAttention,
  sortIssues,
  toEditText,
  worstSeverity,
} from './fields';

function field<T extends string | boolean>(value: T | null, extra: Partial<Field> = {}): Field {
  return {
    value,
    raw: value === null ? null : String(value),
    evidence: { method: 'pdf_text', page: 0, bbox: { x0: 0.1, y0: 0.2, x1: 0.3, y1: 0.25 }, confidence: 0.9, raw_text: null, rule: null },
    status: value === null ? 'missing' : 'ok',
    messages: [],
    candidates: [],
    user_value: null,
    ...extra,
  };
}

const inv = {
  document: { invoice_number: field('INV-1'), invoice_date: field('2024-04-01'), reverse_charge: field(false) },
  supplier: { legal_name: field('Acme Traders'), gstin: field('27AAKFS4821M1Z5'), address_lines: ['Line 1'] },
  buyer: { legal_name: field(null) },
  totals: { grand_total: field('1180.00', { user_value: '1190.00', status: 'corrected' }) },
  items: [{ index: 0, quantity: field('2'), description: field('Widget') }],
  issues: [],
} as unknown as ExtractedInvoice;

const issue = (severity: Issue['severity'], fields: string[], message: string = severity): Issue => ({
  code: 'x',
  severity,
  message,
  fields,
  expected: null,
  actual: null,
});

describe('paths', () => {
  it('reads nested paths including list indices', () => {
    expect(getField(inv, 'document.invoice_number')?.value).toBe('INV-1');
    expect(getField(inv, 'items.0.quantity')?.value).toBe('2');
    expect(getField(inv, 'items.5.quantity')).toBeNull();
    expect(getAtPath(inv, 'supplier.address_lines')).toEqual(['Line 1']);
    expect(getAtPath(inv, 'supplier.__proto__')).toBeUndefined();
    expect(getField(inv, 'supplier.address_lines')).toBeNull();
  });
  it('knows which paths the server accepts', () => {
    expect(isEditablePath('document.invoice_number')).toBe(true);
    expect(isEditablePath('items.3.quantity')).toBe(true);
    expect(isEditablePath('issues.0.message')).toBe(false);
    expect(isEditablePath('document..x')).toBe(false);
    expect(isEditablePath('__class__.x')).toBe(false);
    expect(isEditablePath('document')).toBe(false);
  });
  it('classifies field kinds', () => {
    expect(kindOf('document.invoice_date')).toBe('date');
    expect(kindOf('items.0.rate')).toBe('amount');
    expect(kindOf('items.0.quantity')).toBe('number');
    expect(kindOf('items.0.gst_rate')).toBe('rate');
    expect(kindOf('supplier.gstin')).toBe('gstin');
    expect(kindOf('document.reverse_charge')).toBe('bool');
    expect(kindOf('supplier.address_lines')).toBe('lines');
    expect(kindOf('supplier.legal_name')).toBe('text');
  });
});

describe('effective value', () => {
  it('prefers the correction', () => {
    const f = getField(inv, 'totals.grand_total');
    expect(effectiveValue(f)).toBe('1190.00');
    expect(effectiveMethod(f)).toBe('user');
    expect(effectiveValue(getField(inv, 'document.invoice_number'))).toBe('INV-1');
    expect(effectiveMethod(getField(inv, 'document.invoice_number'))).toBe('pdf_text');
    expect(effectiveValue(null)).toBeNull();
  });
  it('keeps false as a real value', () => {
    expect(effectiveValue(getField(inv, 'document.reverse_charge'))).toBe(false);
  });
});

describe('edit conversions', () => {
  it('round-trips dates and amounts in Indian formats', () => {
    expect(toEditText('2024-04-01', 'date')).toBe('01-04-2024');
    expect(fromEditText('01-04-2024', 'date')).toEqual({ ok: true, value: '2024-04-01' });
    expect(fromEditText('31-02-2024', 'date').ok).toBe(false);
    expect(toEditText('1234567.5', 'amount')).toBe('12,34,567.50');
    expect(fromEditText('12,34,567.50', 'amount')).toEqual({ ok: true, value: '1234567.50' });
    expect(fromEditText('12%', 'rate')).toEqual({ ok: true, value: '12' });
    expect(fromEditText('twelve', 'amount').ok).toBe(false);
  });
  it('empty input clears the correction', () => {
    expect(fromEditText('  ', 'text')).toEqual({ ok: true, value: null });
    expect(fromEditText('', 'amount')).toEqual({ ok: true, value: null });
  });
  it('normalises GSTINs and checks their shape', () => {
    expect(fromEditText('27aakfs4821m1z5', 'gstin')).toEqual({ ok: true, value: '27AAKFS4821M1Z5' });
    expect(fromEditText('27AAKF', 'gstin').ok).toBe(false);
  });
  it('splits address lines', () => {
    expect(fromEditText('a\n\n b \r\nc', 'lines')).toEqual({ ok: true, value: ['a', 'b', 'c'] });
    expect(toEditText(['a', 'b'], 'lines')).toBe('a\nb');
  });
  it('booleans and document types', () => {
    expect(fromEditText('true', 'bool')).toEqual({ ok: true, value: 'true' });
    expect(fromEditText('credit_note', 'doctype')).toEqual({ ok: true, value: 'credit_note' });
    expect(fromEditText('banana', 'doctype').ok).toBe(false);
  });
});

describe('issue mapping', () => {
  const issues = [
    issue('warning', ['totals.grand_total']),
    issue('error', ['totals.grand_total', 'totals.taxable_amount'], 'mismatch'),
    issue('info', ['items.0']),
  ];
  const map = issuesByPath(issues);
  it('maps issues to every referenced path', () => {
    expect(map.get('totals.grand_total')).toHaveLength(2);
    expect(map.get('totals.taxable_amount')).toHaveLength(1);
    expect(worstSeverity(map.get('totals.grand_total'))).toBe('error');
    expect(worstSeverity(undefined)).toBeNull();
  });
  it('row-level item issues apply to each cell', () => {
    expect(issuesFor(map, 'items.0.quantity').map((i) => i.severity)).toEqual(['info']);
    expect(issuesFor(map, 'items.1.quantity')).toEqual([]);
  });
  it('sorts errors first and finds a focus target', () => {
    expect(sortIssues(issues).map((i) => i.severity)).toEqual(['error', 'warning', 'info']);
    expect(issueTarget(issues[1]!, inv)).toBe('totals.grand_total');
    expect(issueTarget(issues[2]!, inv)).toBe('items.0.description');
    expect(issueTarget(issue('error', ['nowhere.x']), inv)).toBeNull();
  });
});

describe('layout helpers', () => {
  it('hides empty secondary fields unless they have issues', () => {
    const def = { key: 'pan', label: 'PAN', secondary: true };
    expect(isVisible(def, null, [], false)).toBe(false);
    expect(isVisible(def, null, [issue('warning', [])], false)).toBe(true);
    expect(isVisible(def, 'X', [], false)).toBe(true);
    expect(isVisible(def, null, [], true)).toBe(true);
    expect(isVisible({ key: 'a', label: 'A' }, null, [], false)).toBe(true);
  });
  it('collects evidence boxes for a page and converts them to CSS', () => {
    const boxes = evidenceBoxes(inv, 0);
    expect(boxes.map((b) => b.path)).toContain('document.invoice_number');
    expect(boxes.map((b) => b.path)).toContain('items.0.quantity');
    expect(evidenceBoxes(inv, 1)).toEqual([]);
    expect(bboxStyle({ x0: 0.3, y0: 0.2, x1: 0.1, y1: 1.4 })).toEqual({
      left: '10.000%',
      top: '20.000%',
      width: '20.000%',
      height: '80.000%',
    });
  });
});

describe('fields to check', () => {
  const doc = {
    document: {
      invoice_number: field('INV-9', { status: 'uncertain' }),
      invoice_date: field('2024-04-01'),
      due_date: field(null), // optional and empty: not listed
    },
    supplier: { legal_name: field('Acme'), gstin: field('27AAKFS4821M1Z5', { status: 'invalid', user_value: '27AAKFS4821M1Z6' }) },
    buyer: { legal_name: field(null) }, // required and missing: listed
    totals: { grand_total: field('100.00') },
    items: [{ index: 0, description: field('Widget'), hsn_sac: field('8471', { status: 'conflict' }), discount: field(null) }],
    issues: [],
  } as unknown as ExtractedInvoice;

  it('lists doubtful, unresolved fields and fields with warnings, in form order', () => {
    const issues = issuesByPath([issue('warning', ['totals.grand_total']), issue('info', ['document.invoice_date'])]);
    const order = fieldOrder(doc);
    expect(order.indexOf('document.invoice_number')).toBeLessThan(order.indexOf('items.0.hsn_sac'));
    expect(order).not.toContain('consignee.legal_name'); // no consignee on this invoice
    expect(attentionPaths(doc, issues)).toEqual([
      'document.invoice_number',
      'buyer.legal_name',
      'totals.grand_total',
      'items.0.hsn_sac',
    ]);
    // a field with an unsaved edit counts as handled
    expect(attentionPaths(doc, issues, { 'buyer.legal_name': 'X' })).not.toContain('buyer.legal_name');
  });

  it('does not ask for what the invoice does not need', () => {
    const bill = (totals: Record<string, Field>, items: Record<string, Field>[] = []): string[] =>
      attentionPaths({ ...doc, totals: { ...totals }, items } as unknown as ExtractedInvoice, new Map()).filter((p) => /^(totals|items)/.test(p));
    const no = field(null);
    expect(bill({ cgst: no, sgst: no, igst: field('180.00') })).toEqual([]);
    expect(bill({ cgst: field('90.00'), sgst: field('90.00'), igst: no })).toEqual([]);
    expect(bill({ cgst: field('90.00'), utgst: field('90.00'), sgst: no, igst: no })).toEqual([]);
    // half of a pair, or no tax at all, still needs a look
    expect(bill({ cgst: field('90.00'), sgst: no, igst: no })).toEqual(['totals.sgst', 'totals.igst']);
    expect(bill({ cgst: no, sgst: no, igst: no })).toEqual(['totals.cgst', 'totals.sgst', 'totals.igst']);
    expect(bill({}, [{ taxable_value: field('100.00'), line_total: no }])).toEqual([]);
    expect(bill({}, [{ taxable_value: no, line_total: no }])).toEqual(['items.0.taxable_value', 'items.0.line_total']);
  });

  it('steps forward and back, wrapping around', () => {
    const order = fieldOrder(doc);
    const att = attentionPaths(doc, new Map());
    expect(att).toEqual(['document.invoice_number', 'buyer.legal_name', 'items.0.hsn_sac']);
    expect(nextAttention(order, att, null, 1)).toBe('document.invoice_number');
    expect(nextAttention(order, att, 'document.invoice_date', 1)).toBe('buyer.legal_name');
    expect(nextAttention(order, att, 'items.0.hsn_sac', 1)).toBe('document.invoice_number');
    expect(nextAttention(order, att, 'buyer.legal_name', -1)).toBe('document.invoice_number');
    expect(nextAttention(order, att, 'document.invoice_number', -1)).toBe('items.0.hsn_sac');
    expect(nextAttention(order, [], null, 1)).toBeNull();
  });
});

describe('removed lines', () => {
  const withRemoved = {
    ...inv,
    items: [
      { index: 1, quantity: field('2'), description: field('Widget') },
      { index: 2, quantity: field(null), description: field('Sub total'), removed: true },
      { index: 3, quantity: field(null), description: field(null, { user_value: 'Loading' }), added_by_user: true },
    ],
  } as unknown as ExtractedInvoice;

  it('leave the review order and the attention list, keeping list positions for the others', () => {
    const order = fieldOrder(withRemoved);
    expect(order.some((p) => p.startsWith('items.1.'))).toBe(false);
    expect(order).toContain('items.0.quantity');
    expect(order).toContain('items.2.quantity');
    expect(attentionPaths(withRemoved, new Map()).some((p) => p.startsWith('items.1.'))).toBe(false);
  });

  it('draw no evidence boxes', () => {
    expect(evidenceBoxes(withRemoved, 0).some((b) => b.path.startsWith('items.1.'))).toBe(false);
    expect(evidenceBoxes(withRemoved, 0).some((b) => b.path === 'items.0.quantity')).toBe(true);
  });
});

describe('edit text keeps the extracted value exactly', () => {
  it.each([
    ['12.345', '12.345'],
    ['1234567.8912', '1234567.8912'],
    ['-0.125', '-0.125'],
    ['1500', '1500.00'],
    ['1234567.5', '1234567.50'],
  ])('amount %s survives Enter-to-confirm unchanged', (value, sent) => {
    const text = toEditText(value, 'amount');
    expect(fromEditText(text, 'amount')).toEqual({ ok: true, value: sent });
  });
  it('still groups the Indian way', () => {
    expect(toEditText('1234567.125', 'amount')).toBe('12,34,567.125');
    expect(toEditText('1234567.5', 'amount')).toBe('12,34,567.50');
  });
  it('does not cut a long text in the middle of a character', () => {
    const text = `${'a'.repeat(499)}😀tail`;
    const r = fromEditText(text, 'text');
    expect(r.ok).toBe(true);
    const v = (r as { value: string }).value;
    expect(v).toBe('a'.repeat(499));
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(v)).toBe(false);
  });
});
