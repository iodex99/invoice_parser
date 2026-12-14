/**
 * The company form as steps with a progress bar: what each step holds and how far along it is (pure, unit-tested).
 *
 * Nothing here blocks saving except a missing name: every ledger left empty uses its standard name, so "not set"
 * is shown as a count to look at, not as an error.
 */
import { LEDGER_SECTIONS, VOUCHER_TYPES, type LedgerSection } from './ledger';

export type StepKey = 'tally' | 'details' | 'ledgers' | 'options' | 'review';
/** done: nothing to look at; todo: not started; check: something to look at; optional: may be skipped. */
export type StepState = 'done' | 'todo' | 'check' | 'optional';

export interface StepInfo {
  key: StepKey;
  label: string;
  state: StepState;
  /** One line on the step, e.g. "18 of 22 names set". */
  summary: string;
}

export interface CompanyDraftView {
  name: string;
  gstins: string[];
  pans: string[];
  stateCode: string;
  /** Masters were read now, or before (saved with the company). */
  tallyRead: boolean;
  tallyNotes: number;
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
    m.use_inventory === true ? 'Inventory on' : 'Accounts only',
    m.bill_by_bill === false ? 'no bill references' : 'bill-by-bill',
    m.deduct_tds === true ? 'TDS deducted' : 'TDS at payment',
  ].join(' · ');
}

export function companySteps(d: CompanyDraftView): StepInfo[] {
  const badGstins = d.gstins.filter((g) => gstinProblem(g)).length;
  const ledgers = ledgerCount(d.mapping);
  const detailsState: StepState = !d.name.trim() || badGstins ? 'check' : d.gstins.length ? 'done' : 'check';
  const detailsSummary = !d.name.trim()
    ? 'Name needed'
    : badGstins
      ? `${badGstins} GSTIN(s) to check`
      : d.gstins.length
        ? `${d.gstins.length} GSTIN(s)${d.stateCode ? `, state ${d.stateCode}` : ''}`
        : 'No GSTIN: invoices cannot be told apart as sales or purchases';
  const steps: StepInfo[] = [
    {
      key: 'tally',
      label: 'From TallyPrime',
      state: d.tallyRead ? 'done' : 'optional',
      summary: d.tallyRead ? (d.tallyNotes ? `Read; ${d.tallyNotes} note(s) to read` : 'Read') : 'Optional, fills the rest for you',
    },
    { key: 'details', label: 'Company', state: detailsState, summary: detailsSummary },
    {
      key: 'ledgers',
      label: 'Tally ledgers',
      state: ledgers.set === ledgers.total ? 'done' : ledgers.set ? 'check' : 'todo',
      summary:
        ledgers.set === ledgers.total
          ? 'All names set'
          : `${ledgers.set} of ${ledgers.total} set; the rest use standard names`,
    },
    { key: 'options', label: 'Options', state: 'done', summary: optionsSummary(d.mapping) },
  ];
  const open = steps.filter((s) => s.state === 'check' || s.state === 'todo').length;
  steps.push({
    key: 'review',
    label: 'Review',
    state: !d.name.trim() ? 'todo' : open ? 'check' : 'done',
    summary: open ? `${open} step(s) to look at` : 'Ready to save',
  });
  return steps;
}

/**
 * Progress for the bar: steps the user has been through with nothing left to look at. A step counts once it was
 * visited, so the bar moves as the user goes; reading the Tally masters counts at once, and skipping that optional
 * step counts once the user has moved past it.
 */
export function progressOf(steps: StepInfo[], visited: ReadonlySet<StepKey>): { done: number; total: number } {
  const counted = steps.filter((s) => s.key !== 'review');
  const done = counted.filter((s) =>
    s.state === 'done' ? visited.has(s.key) || s.key === 'tally' : s.state === 'optional' && visited.has(s.key),
  );
  return { done: done.length, total: counted.length };
}
