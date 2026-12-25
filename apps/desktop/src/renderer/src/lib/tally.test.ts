import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TallyQuestion } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { answer, applyReading, askable, chosenOption, habits, mastersLine, mergeMapping, renameNames, renamesLeft, transactionsLine, unanswered } from './tally';

describe('mergeMapping', () => {
  it('replaces ledger names the file decided and keeps the rest', () => {
    const cur = { sales_ledger: 'Sales @{rate}%', round_off_ledger: 'Rounding', use_inventory: true };
    const out = mergeMapping(cur, { sales_ledger: 'Sales Account - Local GST', sales_ledger_interstate: null });
    expect(out).toEqual({
      sales_ledger: 'Sales Account - Local GST',
      sales_ledger_interstate: null,
      round_off_ledger: 'Rounding',
      use_inventory: true,
    });
  });

  it('combines name lists, the file winning for the same key', () => {
    const cur = { party_ledger_by_gstin: { A: 'Old A', B: 'Kept B' }, unit_aliases: { PCS: 'Pcs' } };
    const out = mergeMapping(cur, { party_ledger_by_gstin: { A: 'Tally A', C: 'Tally C' }, unit_aliases: { NOS: 'Nos' } });
    expect(out.party_ledger_by_gstin).toEqual({ A: 'Tally A', B: 'Kept B', C: 'Tally C' });
    expect(out.unit_aliases).toEqual({ PCS: 'Pcs', NOS: 'Nos' });
  });

  it('takes a list as it is when there was none', () => {
    expect(mergeMapping({}, { overrides: { 'sales:5': 'Sales 5%' } })).toEqual({ overrides: { 'sales:5': 'Sales 5%' } });
  });
});

const stock: TallyQuestion = {
  id: 'stock',
  text: 'How are goods bills entered in Tally?',
  help: null,
  options: [
    { label: 'With stock items', detail: null, apply: { use_inventory: true } },
    { label: 'Amounts only', detail: null, apply: { use_inventory: false } },
  ],
  default: 1,
};
const type: TallyQuestion = {
  id: 'voucher_type:sales',
  text: 'Which voucher type is used for sales?',
  help: null,
  options: ['Tax Invoice A', 'Tax Invoice B'].map((label) => ({
    label,
    detail: null,
    apply: { voucher_type_names: { sales: label } },
  })),
  default: null,
};
const braces: TallyQuestion = {
  id: 'ledger:sales',
  text: 'Which ledger do sales within the state go to?',
  help: null,
  options: [
    { label: 'Sales {main}', detail: null, apply: { overrides: { sales: 'Sales {main}' } } },
    { label: 'Sales Retail', detail: null, apply: { sales_ledger: 'Sales Retail' } },
  ],
  default: null,
};
const nobody = () => false;

describe('questions the files leave open', () => {
  it('takes the likely answer, and leaves the rest to the person', () => {
    const m = applyReading({}, { ledger_mapping: { sales_ledger: 'Sales' }, questions: [stock, type] }, nobody);
    expect(m).toEqual({ sales_ledger: 'Sales', use_inventory: false });
    expect(unanswered([stock, type], m)).toBe(1);
    const done = answer(type, 1, { ...m, voucher_type_names: { purchase: 'Purchase' } });
    expect(done.voucher_type_names).toEqual({ purchase: 'Purchase', sales: 'Tax Invoice B' });
    expect(unanswered([stock, type], done)).toBe(0);
  });

  it('keeps an answer a person gave when the files are read again', () => {
    const reading = { ledger_mapping: {}, questions: [stock] };
    expect(applyReading({ use_inventory: true }, reading, () => true).use_inventory).toBe(true);
    // what stood there without anybody choosing it gives way to the likely answer
    expect(applyReading({ use_inventory: true }, reading, nobody).use_inventory).toBe(false);
  });

  it('asks for a godown only when bills carry stock', () => {
    const godown = { id: 'godown', text: 'Which?', help: null, default: null, options: [{ label: 'Shop', detail: null, apply: { godown: 'Shop' } }] };
    expect(askable([stock, godown], { use_inventory: false })).toEqual([stock]);
    expect(unanswered([godown], { use_inventory: false })).toBe(0);
    expect(unanswered([godown], { use_inventory: true })).toBe(1);
  });

  it('removes what the other answer had set', () => {
    const first = answer(braces, 0, {});
    expect(first).toEqual({ overrides: { sales: 'Sales {main}' } });
    const second = answer(braces, 1, first);
    expect(second).toEqual({ overrides: {}, sales_ledger: 'Sales Retail' });
    expect(chosenOption(braces, second)).toBe(1);
  });
});

describe('names changed in Tally', () => {
  const renamed = { Ledger: { Rent: 'Office Rent', A: 'A Ltd', X: 'Y', Y: 'X' }, Godown: { Shop: 'Showroom' }, 'Stock item': { P: 'Pipe' } };
  it('go into every setting that uses them', () => {
    expect(
      renameNames(
        {
          purchase_ledger: 'Rent',
          sales_ledger: 'X',
          round_off_ledger: 'Y',
          sales_ledger_interstate: null,
          godown: 'Shop',
          use_inventory: true,
          narration_template: 'Rent',
          purchase_ledger_by_party: { A: 'Rent', B: '*' },
          godown_by_party: { A: 'Shop' },
          tds_natures: { Rent: { ledger: 'Rent', rate: '10' } },
          tds_parties: { A: {} },
          batch_items: ['P', 'Q'],
        },
        renamed,
      ),
    ).toEqual({
      purchase_ledger: 'Office Rent',
      sales_ledger: 'Y',
      round_off_ledger: 'X',
      sales_ledger_interstate: null,
      godown: 'Showroom',
      use_inventory: true,
      narration_template: 'Rent',
      purchase_ledger_by_party: { 'A Ltd': 'Office Rent', B: '*' },
      godown_by_party: { 'A Ltd': 'Showroom' },
      tds_natures: { Rent: { ledger: 'Office Rent', rate: '10' } },
      tds_parties: { 'A Ltd': {} },
      batch_items: ['Pipe', 'Q'],
    });
  });
  it('are taken over as the server does it (tests/fixtures/settings_rules.json)', () => {
    const file = fileURLToPath(new URL('../../../../../../tests/fixtures/settings_rules.json', import.meta.url));
    const rules = JSON.parse(readFileSync(file, 'utf8'));
    expect(renameNames(rules.before, rules.renamed)).toEqual(rules.after_renames);
    expect(mergeMapping(rules.before, rules.suggested)).toEqual(rules.after_suggestion);
    const { current, ...reading } = rules.reading;
    expect(applyReading(current, reading, () => true)).toEqual(rules.after_reading);
    expect(applyReading(current, reading, () => false)).toEqual(rules.after_first_reading);
  });
  it('go in once, however many files are read', () => {
    expect(renamesLeft({}, renamed)).toEqual(renamed);
    expect(renamesLeft(renamed, renamed)).toEqual({});
    expect(renamesLeft({ Ledger: { A: 'B' } }, { Ledger: { A: 'C', D: 'E' } })).toEqual({ Ledger: { B: 'C', D: 'E' } });
    expect(renamesLeft({ Ledger: { A: 'B' } }, {})).toEqual({ Ledger: { B: 'A' } });
  });
  it('change nothing when there are none', () => {
    const m = { sales_ledger: 'constructor' };
    expect(renameNames(m, undefined)).toBe(m);
    expect(renameNames(m, { Ledger: { A: 'B' } })).toEqual(m);
  });
});

describe('how the company books', () => {
  it('says it in plain words', () => {
    const lines = habits({
      sales_ledger: 'Sales Local',
      sales_ledger_interstate: 'Sales Interstate',
      purchase_ledger: 'Purchase @{rate}%',
      purchase_ledger_by_party: { 'Swift Logistics': 'Freight Inward', 'Goods Co': '*' },
      use_inventory: true,
      godown: 'Shop',
      tds_natures: { Fees: {} },
      deduct_tds: false,
      party_ledger_by_gstin: { A: 'x' },
    });
    expect(Object.fromEntries(lines.map((l) => [l.label, l.text]))).toEqual({
      Sales: 'Sales Local within the state, Sales Interstate for other states',
      Purchases: 'Purchase @18% (one for each rate)',
      Expenses: '1 supplier has their own ledger',
      Goods: 'Entered with stock items, in Shop',
      Bills: 'Bill by bill, each under its own number',
      TDS: 'Deducted when paying, not on the bill',
      Parties: '1 party recognised by GSTIN',
    });
    expect(lines.find((l) => l.key === 'expenses')?.pairs).toEqual([['Swift Logistics', 'Freight Inward']]);
    expect(habits({ bill_by_bill: false }).find((l) => l.key === 'bills')?.text).toBe('On account, not bill by bill');
  });

  it('counts what was read', () => {
    expect(mastersLine({ ledgers: 164, stock_items: 22 })).toBe('164 ledgers, 22 stock items');
    expect(mastersLine({ ledgers: 1 })).toBe('1 ledger');
    expect(
      transactionsLine({
        read_at: '2026-12-19T10:00:00Z',
        vouchers: 66,
        bills: 18,
        date_from: '2027-03-01',
        date_to: '2027-03-31',
        suppliers: 5,
        with_items: 12,
        without_items: 0,
        tds_on_bill: 4,
      }),
    ).toBe('66 vouchers, 01-03-2027 to 31-03-2027');
    const later = { read_at: '', vouchers: 1, bills: 1, date_from: null, date_to: null, suppliers: 0 };
    expect(transactionsLine({ ...later, with_items: 0, without_items: 1, tds_on_bill: 0, bills_before: 6 })).toBe(
      '1 voucher · with 6 bills read before',
    );
  });
});
