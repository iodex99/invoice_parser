import type { LearnedRule } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RULE_FILTER,
  RULE_SORTS,
  choices,
  fieldLabel,
  filterRules,
  isRuleFiltered,
  ruleSortFrom,
  stateCounts,
  toggleRuleSort,
  type RuleFilter,
} from './ruleList';

const rule = (id: string, over: Partial<LearnedRule>): LearnedRule => ({
  id,
  supplier_gstin: '27AAPFU0939F1ZV',
  field: 'supplier.legal_name',
  original: 'GALAXY MOBlLE',
  value: 'Galaxy Mobile Distributors',
  confirmations: 1,
  version: 1,
  active: true,
  created_at: '2026-12-14T05:00:00Z',
  created_by: 'u1',
  ...over,
});

const now = new Date('2026-12-14T18:00:00Z');
const list = [
  rule('name', { confirmations: 4 }),
  rule('hsn', { field: 'items.hsn_sac', original: '85l7', value: '8517', created_at: '2026-12-10T05:00:00Z', confirmations: 2 }),
  rule('unit', {
    supplier_gstin: '24AAACA1234A1Z5',
    field: 'items.uom',
    original: 'Nos.',
    value: 'NOS',
    created_at: '2026-11-01T05:00:00Z',
  }),
  rule('old', { field: 'buyer.state', original: 'Maharastra', value: 'Maharashtra', active: false, confirmations: 9 }),
];
const f = (over: Partial<RuleFilter>): RuleFilter => ({ ...DEFAULT_RULE_FILTER, ...over });
const ids = (rs: LearnedRule[]): string[] => rs.map((r) => r.id);

describe('learned corrections list', () => {
  it('shows the rules in use, newest first, by default', () => {
    expect(ids(filterRules(list, DEFAULT_RULE_FILTER, now))).toEqual(['name', 'hsn', 'unit']);
    expect(isRuleFiltered(DEFAULT_RULE_FILTER)).toBe(false);
  });

  it('counts in use and switched off within the other filters', () => {
    expect(stateCounts(list, DEFAULT_RULE_FILTER, now)).toEqual({ active: 3, off: 1, all: 4 });
    expect(stateCounts(list, f({ supplier: '27AAPFU0939F1ZV' }), now)).toEqual({ active: 2, off: 1, all: 3 });
    expect(ids(filterRules(list, f({ state: 'off' }), now))).toEqual(['old']);
  });

  it('searches the GSTIN, the field name and both readings', () => {
    expect(ids(filterRules(list, f({ q: '8517' }), now))).toEqual(['hsn']);
    expect(ids(filterRules(list, f({ q: 'item unit' }), now))).toEqual(['unit']);
    expect(ids(filterRules(list, f({ q: '24aaaca' }), now))).toEqual(['unit']);
    expect(ids(filterRules(list, f({ q: 'maharastra', state: 'all' }), now))).toEqual(['old']);
  });

  it('filters by supplier, field and when it was learned', () => {
    expect(ids(filterRules(list, f({ field: 'items.hsn_sac' }), now))).toEqual(['hsn']);
    expect(ids(filterRules(list, f({ created: '7' }), now))).toEqual(['name', 'hsn']);
    expect(choices(list, 'supplier_gstin')).toEqual([
      ['24AAACA1234A1Z5', 1],
      ['27AAPFU0939F1ZV', 3],
    ]);
    expect(choices(list, 'field').map(([k]) => fieldLabel(k))).toEqual([
      'Buyer state',
      'Item HSN/SAC',
      'Item unit',
      'Supplier name',
    ]);
    expect(fieldLabel('something.new')).toBe('something.new');
    expect(fieldLabel('constructor')).toBe('constructor');
  });

  it('sorts by confirmations, supplier and field; ties stay newest first', () => {
    expect(ids(filterRules(list, f({ state: 'all', sort: { by: 'confirmations', desc: true } }), now))).toEqual([
      'old',
      'name',
      'hsn',
      'unit',
    ]);
    expect(ids(filterRules(list, f({ sort: { by: 'supplier', desc: false } }), now))).toEqual(['unit', 'name', 'hsn']);
    expect(ids(filterRules(list, f({ sort: { by: 'field', desc: false } }), now))).toEqual(['hsn', 'unit', 'name']);
  });

  it('keeps the sort list and headings in step', () => {
    for (const o of RULE_SORTS) expect(ruleSortFrom(o.value)).toEqual(o.sort);
    expect(ruleSortFrom('x')).toEqual(DEFAULT_RULE_FILTER.sort);
    expect(toggleRuleSort(DEFAULT_RULE_FILTER.sort, 'created')).toEqual({ by: 'created', desc: false });
    expect(toggleRuleSort(DEFAULT_RULE_FILTER.sort, 'confirmations')).toEqual({ by: 'confirmations', desc: true });
    expect(toggleRuleSort(DEFAULT_RULE_FILTER.sort, 'field')).toEqual({ by: 'field', desc: false });
  });
});
