import type { BillKind, ExportChoices, ExportChosen, ExportPlan } from '@invoice-parser/shared-types';

/**
 * Before an export: how this client's TallyPrime takes the bills. Each client keeps Tally its own way (stock items or
 * amounts only, bill by bill or on account, TDS, its own voucher types), so every export asks, but only what matters
 * for the bills in it, with the company's usual answer chosen. Stock items or amounts only is never chosen for the
 * person: it decides whether Tally's stock moves.
 */

export const KINDS: BillKind[] = ['purchase', 'sales', 'credit_note', 'debit_note'];

export const KIND_LABEL: Record<BillKind, string> = {
  purchase: 'Purchase bills',
  sales: 'Sales invoices',
  credit_note: 'Credit notes',
  debit_note: 'Debit notes',
};

export interface Answers {
  kinds: BillKind[];
  /** null: not answered yet. */
  withItems: boolean | null;
  godown: string;
  billByBill: boolean;
  deductTds: boolean;
  voucherTypes: Partial<Record<BillKind, string>>;
  remember: boolean;
}

export function kindsIn(plan: ExportPlan): BillKind[] {
  return KINDS.filter((k) => (plan.bills[k] ?? 0) > 0);
}

export function initialAnswers(plan: ExportPlan): Answers {
  const kinds = kindsIn(plan);
  return {
    kinds,
    withItems: null,
    godown: plan.godown,
    billByBill: plan.bill_by_bill,
    deductTds: plan.tds.possible && plan.tds.usual,
    voucherTypes: Object.fromEntries(kinds.map((k) => [k, plan.voucher_types[k]?.usual ?? ''])),
    remember: false,
  };
}

const sum = (counts: Partial<Record<BillKind, number>>, kinds: BillKind[]): number =>
  kinds.reduce((t, k) => t + (counts[k] ?? 0), 0);

export const billsIn = (plan: ExportPlan, a: Answers): number => sum(plan.bills, a.kinds);
export const goodsIn = (plan: ExportPlan, a: Answers): number => sum(plan.goods_bills, a.kinds);

export type QuestionId = 'kinds' | 'items' | 'godown' | 'bills' | 'tds' | `vtype:${BillKind}`;

/** The questions that matter for the bills chosen, in the order they are asked. */
export function questions(plan: ExportPlan, a: Answers): QuestionId[] {
  const out: QuestionId[] = [];
  if (kindsIn(plan).length > 1) out.push('kinds');
  if (goodsIn(plan, a) > 0) {
    out.push('items');
    if (a.withItems === true && plan.godowns.length > 1) out.push('godown');
  }
  if (a.kinds.length) out.push('bills');
  if (a.kinds.includes('purchase') && plan.tds.possible) out.push('tds');
  for (const k of a.kinds) if ((plan.voucher_types[k]?.options.length ?? 0) > 1) out.push(`vtype:${k}`);
  return out;
}

/** Why the export cannot be made yet, or null. */
export function missing(plan: ExportPlan, a: Answers): string | null {
  if (!a.kinds.length) return 'Choose at least one kind of bill.';
  if (questions(plan, a).includes('items') && a.withItems === null)
    return 'Choose how goods bills are entered in this company’s Tally.';
  return null;
}

/** What is sent: only the answers that apply to the bills chosen. */
export function toChoices(plan: ExportPlan, a: Answers): ExportChoices {
  const asked = questions(plan, a);
  const out: ExportChoices = { bill_by_bill: a.billByBill };
  if (a.kinds.length < kindsIn(plan).length) out.kinds = [...a.kinds];
  if (asked.includes('items') && a.withItems !== null) out.with_items = a.withItems;
  if (asked.includes('godown')) out.godown = a.godown;
  if (asked.includes('tds')) out.deduct_tds = a.deductTds;
  // only a type the person changed: the usual one may predate the client's Tally file
  const types = Object.fromEntries(
    a.kinds
      .filter((k) => a.voucherTypes[k] && a.voucherTypes[k] !== plan.voucher_types[k]?.usual)
      .map((k) => [k, a.voucherTypes[k]!]),
  );
  if (Object.keys(types).length) out.voucher_types = types;
  if (a.remember && changedFromUsual(plan, a).length) out.remember = true;
  return out;
}

/** The answers that differ from the company's usual way, as words (what "remember" would change). */
export function changedFromUsual(plan: ExportPlan, a: Answers): string[] {
  const asked = questions(plan, a);
  const out: string[] = [];
  if (asked.includes('items') && a.withItems !== null && a.withItems !== plan.with_items.usual)
    out.push(a.withItems ? 'with stock items' : 'amounts only');
  if (asked.includes('godown') && a.godown !== plan.godown) out.push(`godown ${a.godown}`);
  if (a.billByBill !== plan.bill_by_bill) out.push(a.billByBill ? 'bill by bill' : 'on account');
  if (asked.includes('tds') && a.deductTds !== plan.tds.usual) out.push(a.deductTds ? 'TDS deducted' : 'no TDS');
  for (const k of a.kinds) {
    const usual = plan.voucher_types[k]?.usual;
    if (a.voucherTypes[k] && usual && a.voucherTypes[k] !== usual) out.push(`${a.voucherTypes[k]} for ${KIND_LABEL[k].toLowerCase()}`);
  }
  return out;
}

/** One line on how an export's bills went into Tally. */
export function chosenSummary(c: ExportChosen): string {
  const parts = [c.kinds.map((k) => KIND_LABEL[k]).join(', ')];
  if (c.with_items === true) parts.push(c.godown ? `with stock items (${c.godown})` : 'with stock items');
  if (c.with_items === false) parts.push('amounts only');
  parts.push(c.bill_by_bill ? 'bill by bill' : 'on account');
  if (c.deduct_tds) parts.push('TDS deducted');
  const types = c.kinds.map((k) => c.voucher_types[k]).filter((t): t is string => !!t);
  if (types.length) parts.push(`voucher type ${[...new Set(types)].join(', ')}`);
  return parts.join(' · ');
}
