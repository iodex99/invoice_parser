import type { ExportPlan } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { changedFromUsual, chosenSummary, initialAnswers, missing, questions, toChoices } from './exportChoices';

const plan = (over: Partial<ExportPlan> = {}): ExportPlan => ({
  count: 5,
  bills: { purchase: 4, sales: 1 },
  goods_bills: { purchase: 3 },
  unclassified: 0,
  with_items: { usual: true, why: 'In its Tally, 120 bills were entered with stock items and 4 with amounts only.', warn_with: null, batch_items: 0 },
  godowns: ['Main Location', 'Shop'],
  godown: 'Main Location',
  bill_by_bill: true,
  tds: { possible: true, usual: false },
  voucher_types: {
    purchase: { usual: 'Purchase', options: ['Purchase', 'Purchase GST'] },
    sales: { usual: 'Sales', options: ['Sales'] },
  },
  tally_read: true,
  ...over,
});

describe('export questions', () => {
  it('asks only what matters for the bills chosen', () => {
    const p = plan();
    const a = initialAnswers(p);
    expect(questions(p, a)).toEqual(['kinds', 'items', 'bills', 'tds', 'vtype:purchase']);
    expect(questions(p, { ...a, withItems: true })).toContain('godown');
    // sales only: no goods lines, no TDS, one sales type
    expect(questions(p, { ...a, kinds: ['sales'] })).toEqual(['kinds', 'bills']);
    const one = plan({ bills: { sales: 2 }, goods_bills: {}, godowns: [], voucher_types: { sales: { usual: 'Sales', options: [] } } });
    expect(questions(one, initialAnswers(one))).toEqual(['bills']);
  });

  it('never chooses stock items or amounts only for the person', () => {
    const p = plan();
    const a = initialAnswers(p);
    expect(a.withItems).toBeNull();
    expect(missing(p, a)).toMatch(/goods bills/);
    expect(missing(p, { ...a, withItems: false })).toBeNull();
    expect(missing(p, { ...a, kinds: ['sales'] })).toBeNull(); // nothing to stock
    expect(missing(p, { ...a, kinds: [] })).toMatch(/at least one/);
  });

  it('sends only the answers that apply, and the voucher types changed', () => {
    const p = plan();
    const a = { ...initialAnswers(p), withItems: true, godown: 'Shop' };
    expect(toChoices(p, a)).toEqual({ bill_by_bill: true, with_items: true, godown: 'Shop', deduct_tds: false });
    const b = { ...a, kinds: ['purchase' as const], voucherTypes: { purchase: 'Purchase GST' }, remember: true };
    expect(toChoices(p, b)).toEqual({
      bill_by_bill: true,
      kinds: ['purchase'],
      with_items: true,
      godown: 'Shop',
      deduct_tds: false,
      voucher_types: { purchase: 'Purchase GST' },
      remember: true,
    });
    // nothing differs from the usual way: nothing to remember
    expect(toChoices(p, { ...initialAnswers(p), withItems: true, remember: true }).remember).toBeUndefined();
  });

  it('names what differs from the usual way', () => {
    const p = plan();
    const a = { ...initialAnswers(p), withItems: false, billByBill: false, deductTds: true };
    expect(changedFromUsual(p, a)).toEqual(['amounts only', 'on account', 'TDS deducted']);
    expect(changedFromUsual(p, { ...initialAnswers(p), withItems: true })).toEqual([]);
  });

  it('sums up an export in one line', () => {
    expect(
      chosenSummary({
        kinds: ['purchase'],
        with_items: true,
        godown: 'Shop',
        bill_by_bill: false,
        deduct_tds: true,
        voucher_types: { purchase: 'Purchase GST' },
      }),
    ).toBe('Purchase bills · with stock items (Shop) · on account · TDS deducted · voucher type Purchase GST');
    expect(
      chosenSummary({ kinds: ['sales'], with_items: null, godown: null, bill_by_bill: true, deduct_tds: null, voucher_types: { sales: 'Sales' } }),
    ).toBe('Sales invoices · bill by bill · voucher type Sales');
  });
});
