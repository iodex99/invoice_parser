import type { Field, LineItem } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { fillOffer } from './fill';

const field = (value: string | null, user_value: string | null = null): Field<string> =>
  ({ value, user_value, status: value ? 'ok' : 'missing', raw: value, evidence: null, messages: [], candidates: [] }) as unknown as Field<string>;

const line = (i: number, description: string, gst: string | null, corrected: string | null = null): { item: LineItem; i: number } => ({
  i,
  item: { description: field(description), gst_rate: field(gst, corrected), hsn_sac: field(null), uom: field('NOS'), rate: field(null) } as unknown as LineItem,
});

const lines = [line(0, 'Panel light 18W', null), line(1, 'MCB 32A', null), line(2, 'panel  Light 18w', null), line(3, 'Cable', '5')];

describe('typing a value once', () => {
  it('offers the empty lines of the same item, and every empty line', () => {
    expect(fillOffer(lines, 'items.0.gst_rate', { 'items.0.gst_rate': '18' })).toEqual({
      column: 'GST %',
      text: '18',
      same: ['items.2.gst_rate'],
      empty: ['items.1.gst_rate', 'items.2.gst_rate'],
    });
  });

  it('never touches a line that has a value, read or typed', () => {
    const o = fillOffer(lines, 'items.0.gst_rate', { 'items.0.gst_rate': '18', 'items.2.gst_rate': '12' });
    expect(o?.same).toEqual([]);
    expect(o?.empty).toEqual(['items.1.gst_rate']);
    // a corrected value counts, too; a line cleared by the person is empty again
    expect(fillOffer([lines[0]!, line(1, 'x', null, '28')], 'items.0.gst_rate', { 'items.0.gst_rate': '18' })).toBeNull();
    expect(fillOffer([lines[0]!, line(1, 'x', '5')], 'items.0.gst_rate', { 'items.0.gst_rate': '18', 'items.1.gst_rate': '' })?.empty).toHaveLength(1);
  });

  it('offers nothing without a good value, or for a column that differs line by line', () => {
    expect(fillOffer(lines, 'items.0.gst_rate', {})).toBeNull();
    expect(fillOffer(lines, 'items.0.gst_rate', { 'items.0.gst_rate': 'abc' })).toBeNull();
    expect(fillOffer(lines, 'items.0.rate', { 'items.0.rate': '10' })).toBeNull();
    expect(fillOffer(lines, 'totals.cgst', {})).toBeNull();
    expect(fillOffer(lines, null, {})).toBeNull();
    // nothing is empty
    expect(fillOffer(lines, 'items.0.uom', {})).toBeNull();
  });
});
