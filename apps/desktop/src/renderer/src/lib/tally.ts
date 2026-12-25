/**
 * What a company's TallyPrime files (masters and transactions) decide about its ledger settings, the few questions
 * they leave open, and how the company books in plain words. Pure, unit-tested.
 */
import type { MasterKind, TallyMastersSuggestion, TallyQuestion, TallyTransactions } from '@invoice-parser/shared-types';
import { formatCount, formatDate } from './format';
import { countOf, previewName } from './ledger';

type Obj = Record<string, unknown>;

/** Ledger settings keyed by name (parties, units, voucher types, per-rate overrides): combined, not replaced. */
const MAP_FIELDS = new Set([
  'overrides',
  'party_ledger_by_gstin',
  'party_ledger_by_name',
  'purchase_ledger_by_party',
  'godown_by_party',
  'unit_aliases',
  'voucher_type_names',
  'stock_item_by_description',
  'purchase_ledger_by_sac',
  'tds_natures',
  'tds_nature_by_ledger',
  'tds_parties',
  'foreign_currency_ledgers',
]);

function isRecord(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Merge ledger settings read from TallyPrime files into the company's current ones. A ledger name the file decided
 * replaces the current one; lists of names are combined, the file's entry winning for the same key. Settings the
 * file did not decide are kept as they are.
 */
export function mergeMapping(current: Obj, add: Obj): Obj {
  const out: Obj = { ...current };
  for (const [k, v] of Object.entries(add)) {
    const cur = current[k];
    out[k] = MAP_FIELDS.has(k) && isRecord(cur) && isRecord(v) ? { ...cur, ...v } : v;
  }
  return out;
}

// ---------------------------------------------------------------- names changed in Tally
type Kind = MasterKind | null;

/** Settings kept by name: the kind of master their names and their values are (null: not a name in Tally). */
const NAMES_IN: Record<string, [Kind, Kind]> = {
  overrides: [null, 'Ledger'],
  purchase_ledger_by_sac: [null, 'Ledger'],
  purchase_ledger_by_party: ['Ledger', 'Ledger'],
  party_ledger_by_gstin: [null, 'Ledger'],
  party_ledger_by_name: [null, 'Ledger'],
  tds_nature_by_ledger: ['Ledger', null],
  tds_parties: ['Ledger', null],
  foreign_currency_ledgers: ['Ledger', null],
  godown_by_party: ['Ledger', 'Godown'],
  stock_item_by_description: [null, 'Stock item'],
  voucher_type_names: [null, 'Voucher type'],
  unit_aliases: [null, 'Unit'],
};

export type Renamed = NonNullable<TallyMastersSuggestion['renamed']>;

/** What is left to rename in the form when files are read again: each reading tells every change since the company was
 * saved, and those taken in already must not go in twice (a name may have changed again, or two may have swapped). */
export function renamesLeft(done: Renamed, now: Renamed): Renamed {
  const out: Renamed = {};
  for (const kind of new Set([...Object.keys(done), ...Object.keys(now)]) as Set<MasterKind>) {
    const was = done[kind] ?? {};
    const is = now[kind] ?? {};
    const left = [...new Set([...Object.keys(was), ...Object.keys(is)])]
      .map((name) => [was[name] ?? name, is[name] ?? name] as const)
      .filter(([a, b]) => a !== b);
    if (left.length) out[kind] = Object.fromEntries(left);
  }
  return out;
}

/**
 * The settings with the names Tally has now. Tally keeps a master's id when its name changes, so the server knows
 * which name became which; everything chosen for the old name goes on under the new one.
 */
export function renameNames(m: Obj, renamed: Renamed | undefined): Obj {
  if (!renamed || !Object.keys(renamed).length) return m;
  const now = (kind: Kind, v: unknown): unknown => {
    const names = kind ? renamed[kind] : undefined;
    return names && typeof v === 'string' && Object.hasOwn(names, v) ? names[v] : v;
  };
  const out: Obj = {};
  for (const [k, v] of Object.entries(m)) {
    const kinds = NAMES_IN[k];
    if (kinds && isRecord(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([n, x]) => [now(kinds[0], n) as string, now(kinds[1], x)]));
    } else if (k === 'tds_natures' && isRecord(v)) {
      out[k] = Object.fromEntries(
        Object.entries(v).map(([n, x]) => [n, isRecord(x) ? { ...x, ledger: now('Ledger', x.ledger) } : x]),
      );
    } else if (k === 'batch_items' && Array.isArray(v)) {
      out[k] = v.map((x) => now('Stock item', x));
    } else if (k === 'godown') {
      out[k] = now('Godown', v);
    } else {
      out[k] = k === 'narration_template' ? v : now('Ledger', v);
    }
  }
  return out;
}

// ---------------------------------------------------------------- questions the files leave open
/** The option the settings hold now, or null when none of them is set. */
export function chosenOption(q: TallyQuestion, mapping: Obj): number | null {
  const at = q.options.findIndex((o) =>
    Object.entries(o.apply).every(([k, v]) => {
      const cur = mapping[k];
      return isRecord(v) ? isRecord(cur) && Object.entries(v).every(([n, x]) => cur[n] === x) : cur === v;
    }),
  );
  return at < 0 ? null : at;
}

/** Choose one option; what another option had put in a list of names goes, so it cannot win over the new answer. */
export function answer(q: TallyQuestion, option: number, mapping: Obj): Obj {
  const out: Obj = { ...mapping };
  for (const o of q.options) {
    for (const [k, v] of Object.entries(o.apply)) {
      const cur = out[k];
      if (!isRecord(v) || !isRecord(cur)) continue;
      out[k] = Object.fromEntries(Object.entries(cur).filter(([n, x]) => v[n] !== x));
    }
  }
  return mergeMapping(out, q.options[option]!.apply);
}

/**
 * The settings after reading files. Where a question is left open, an answer a person gave before (``answered``)
 * stands; otherwise the option most vouchers point to is taken until the person says otherwise.
 */
export function applyReading(
  current: Obj,
  s: Pick<TallyMastersSuggestion, 'ledger_mapping' | 'questions'>,
  answered: (questionId: string) => boolean,
): Obj {
  let out = mergeMapping(current, s.ledger_mapping);
  for (const q of s.questions) {
    const before = answered(q.id) ? chosenOption(q, current) : null;
    const pick = before ?? q.default;
    if (pick !== null) out = answer(q, pick, out);
  }
  return out;
}

/** The questions that matter with the answers so far: no godown is asked for when bills carry no stock. */
export function askable(questions: readonly TallyQuestion[], mapping: Obj): TallyQuestion[] {
  return questions.filter((q) => q.id !== 'godown' || mapping.use_inventory === true);
}

export function unanswered(questions: readonly TallyQuestion[], mapping: Obj): number {
  return askable(questions, mapping).filter((q) => chosenOption(q, mapping) === null).length;
}

// ---------------------------------------------------------------- how the company books, in plain words
export interface Habit {
  key: string;
  label: string;
  text: string;
  /** A longer list behind the line: supplier and the ledger its bills go to. */
  pairs?: [string, string][];
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const n = (count: number, one: string, many = `${one}s`): string => `${formatCount(count)} ${count === 1 ? one : many}`;

/** A ledger setting as a name to read: a per-rate pattern is shown with a rate in it. */
function shownName(v: string): string {
  return /\{(rate|half)\}/.test(v) ? `${previewName(v, 18)} (one for each rate)` : v;
}

function sides(m: Obj, side: 'sales' | 'purchase'): string {
  const local = str(m[`${side}_ledger`]);
  const inter = str(m[`${side}_ledger_interstate`]);
  if (!local && !inter) return countOf(m.overrides) ? 'One ledger for each rate' : '';
  return inter && inter !== local
    ? `${shownName(local || 'Standard name')} within the state, ${shownName(inter)} for other states`
    : shownName(local);
}

/** The few lines that sum up the settings, for a person to recognise (or not) as the way this company works. */
export function habits(m: Obj): Habit[] {
  const out: Habit[] = [];
  const sales = sides(m, 'sales');
  const purchase = sides(m, 'purchase');
  if (sales) out.push({ key: 'sales', label: 'Sales', text: sales });
  if (purchase) out.push({ key: 'purchase', label: 'Purchases', text: purchase });
  const bySupplier = isRecord(m.purchase_ledger_by_party) ? Object.entries(m.purchase_ledger_by_party) : [];
  const own = bySupplier.filter(([, led]) => led !== '*').map(([p, led]): [string, string] => [p, String(led)]);
  if (own.length) {
    out.push({
      key: 'expenses',
      label: 'Expenses',
      text: `${n(own.length, 'supplier has', 'suppliers have')} their own ledger`,
      pairs: own.sort((a, b) => a[0].localeCompare(b[0], 'en-IN')),
    });
  }
  out.push({
    key: 'stock',
    label: 'Goods',
    text: m.use_inventory === true ? `Entered with stock items, in ${str(m.godown) || 'Main Location'}` : 'Amounts only, no stock items',
  });
  out.push({
    key: 'bills',
    label: 'Bills',
    text: m.bill_by_bill === false ? 'On account, not bill by bill' : 'Bill by bill, each under its own number',
  });
  if (countOf(m.tds_natures)) {
    out.push({ key: 'tds', label: 'TDS', text: m.deduct_tds === true ? 'Deducted on the bill' : 'Deducted when paying, not on the bill' });
  }
  const parties = countOf(m.party_ledger_by_gstin);
  if (parties) out.push({ key: 'parties', label: 'Parties', text: `${n(parties, 'party', 'parties')} recognised by GSTIN` });
  return out;
}

/** "66 vouchers, 01-03-2027 to 31-03-2027", and the bills read before that count with them. */
export function transactionsLine(t: TallyTransactions): string {
  const period = t.date_from && t.date_to ? `, ${formatDate(t.date_from)} to ${formatDate(t.date_to)}` : '';
  const before = t.bills_before ? ` · with ${n(t.bills_before, 'bill')} read before` : '';
  return `${n(t.vouchers, 'voucher')}${period}${before}`;
}

/** "164 ledgers, 22 stock items". */
export function mastersLine(counts: Record<string, number>): string {
  const items = counts.stock_items ?? 0;
  return [n(counts.ledgers ?? 0, 'ledger'), ...(items ? [n(items, 'stock item')] : [])].join(', ');
}
