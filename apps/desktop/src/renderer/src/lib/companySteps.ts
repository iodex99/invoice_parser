/**
 * The company form as steps with a progress bar: what each step holds and how far along it is (pure, unit-tested).
 *
 * Nothing here blocks saving except a missing name: every ledger left empty uses its standard name, so "not set"
 * is shown as a count to look at, not as an error.
 */
import { LEDGER_SECTIONS, VOUCHER_TYPES, type LedgerSection } from './ledger';

export type StepKey = 'details' | 'tally' | 'ledgers';
/** done: nothing to look at; todo: not started; check: something to look at; optional: may be skipped. */
export type StepState = 'done' | 'todo' | 'check' | 'optional';

export interface StepInfo {
  key: StepKey;
  label: string;
  state: StepState;
  /** A few words on the step, e.g. "12 of 26 filled in". */
  summary: string;
}

export interface CompanyDraftView {
  name: string;
  gstins: string[];
  /** Masters were read now, or before (saved with the company). */
  tallyRead: boolean;
  transactionsRead: boolean;
  /** Questions the Tally files leave open that nobody answered yet. */
  openQuestions: number;
  mapping: Record<string, unknown>;
}

const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const B36 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Why a GSTIN cannot be right (format or check digit), or null. The server checks again on save. */
export function gstinProblem(g: string): string | null {
  if (!GSTIN_RE.test(g)) return `${g}: not in the GSTIN format (15 characters, e.g. 27AAKFS4821M1Z5).`;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = B36.indexOf(g[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  const check = B36[(36 - (sum % 36)) % 36];
  return check === g[14] ? null : `${g}: the last character should be ${check}; check for a typing mistake.`;
}

export interface SectionCount {
  set: number;
  total: number;
}

const isSet = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/** How many names of one ledger section are set (the rest use standard names). */
export function sectionCount(section: LedgerSection, m: Record<string, unknown>): SectionCount {
  return { set: section.fields.filter((f) => isSet(m[f.key])).length, total: section.fields.length };
}

export function voucherTypeCount(m: Record<string, unknown>): SectionCount {
  const vt = m.voucher_type_names && typeof m.voucher_type_names === 'object' ? (m.voucher_type_names as Record<string, unknown>) : {};
  return { set: VOUCHER_TYPES.filter((t) => isSet(vt[t.key])).length, total: VOUCHER_TYPES.length };
}

export function ledgerCount(m: Record<string, unknown>): SectionCount {
  return [...LEDGER_SECTIONS.map((s) => sectionCount(s, m)), voucherTypeCount(m)].reduce(
    (a, b) => ({ set: a.set + b.set, total: a.total + b.total }),
    { set: 0, total: 0 },
  );
}

export function optionsSummary(m: Record<string, unknown>): string {
  return [
    m.use_inventory === true ? 'Stock items' : 'Accounts only',
    m.bill_by_bill === false ? 'no bills' : 'bill-wise',
    ...(m.deduct_tds === true ? ['TDS'] : []),
  ].join(' · ');
}

/**
 * The three steps: the company itself first (only its name is required), then the client's Tally files (optional;
 * they fill the ledger names), then the ledger names (empty ones use the standard names, so nothing there blocks).
 */
export function companySteps(d: CompanyDraftView): StepInfo[] {
  const bad = d.gstins.filter((g) => gstinProblem(g)).length;
  const named = ledgerCount(d.mapping);
  return [
    {
      key: 'details',
      label: 'Company',
      state: !d.name.trim() ? 'todo' : bad || !d.gstins.length ? 'check' : 'done',
      summary: !d.name.trim()
        ? 'Name and GSTIN'
        : bad
          ? 'Check the GSTIN'
          : d.gstins.length
            ? d.gstins.length === 1
              ? d.gstins[0]!
              : `${d.gstins.length} GSTINs`
            : 'No GSTIN yet',
    },
    {
      key: 'tally',
      label: 'Tally files',
      state: !d.tallyRead ? 'optional' : d.openQuestions ? 'check' : 'done',
      summary: !d.tallyRead
        ? 'Optional'
        : d.openQuestions
          ? `${d.openQuestions} question${d.openQuestions === 1 ? '' : 's'} to answer`
          : d.transactionsRead
            ? 'Masters and transactions'
            : 'Masters only',
    },
    {
      key: 'ledgers',
      label: 'Ledger names',
      state: 'done',
      summary: named.set ? `${named.set} of ${named.total} filled in` : 'Standard names',
    },
  ];
}

/**
 * Progress for the bar: steps seen (or open now) with nothing left to do. Skipping the optional Tally files counts
 * once the user has moved past it.
 */
export function progressOf(steps: StepInfo[], seen: ReadonlySet<StepKey>): { done: number; total: number } {
  const done = steps.filter((s) => seen.has(s.key) && (s.state === 'done' || s.state === 'optional'));
  return { done: done.length, total: steps.length };
}
