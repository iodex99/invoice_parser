import { describe, expect, it } from 'vitest';
import { companySteps, gstinProblem, ledgerCount, progressOf, type CompanyDraftView, type StepKey } from './companySteps';

const draft = (over: Partial<CompanyDraftView> = {}): CompanyDraftView => ({
  name: 'Maharashtra Demo Traders',
  gstins: ['27AAKFM4521Q1ZR'],
  pans: [],
  stateCode: '27',
  tallyRead: false,
  tallyNotes: 0,
  mapping: {},
  ...over,
});

const byKey = (d: CompanyDraftView) => Object.fromEntries(companySteps(d).map((s) => [s.key, s]));

describe('gstinProblem', () => {
  it('accepts GSTINs whose check character is right', () => {
    expect(gstinProblem('27AAKFM4521Q1ZR')).toBeNull();
    expect(gstinProblem('29AAGCB7383J1Z4')).toBeNull();
  });
  it('names the expected check character for a typing mistake', () => {
    expect(gstinProblem('27AAKFM4521Q1ZS')).toMatch(/should be R/);
  });
  it('rejects text that is not a GSTIN', () => {
    expect(gstinProblem('27AAKFM4521Q1')).toMatch(/format/);
    expect(gstinProblem('27aakfm4521q1zr')).toMatch(/format/);
  });
});

describe('companySteps', () => {
  it('has five steps ending in review', () => {
    expect(companySteps(draft()).map((s) => s.key)).toEqual(['tally', 'details', 'ledgers', 'options', 'review']);
  });
  it('treats reading Tally masters as optional until done', () => {
    expect(byKey(draft()).tally?.state).toBe('optional');
    const read = byKey(draft({ tallyRead: true, tallyNotes: 2 })).tally;
    expect(read?.state).toBe('done');
    expect(read?.summary).toMatch(/2 note/);
  });
  it('asks for a name and flags a bad GSTIN', () => {
    expect(byKey(draft({ name: ' ' })).details?.summary).toBe('Name needed');
    expect(byKey(draft({ name: ' ' })).review?.state).toBe('todo');
    expect(byKey(draft({ gstins: ['27AAKFM4521Q1ZS'] })).details?.state).toBe('check');
  });
  it('counts ledger names as set, never as errors', () => {
    const none = byKey(draft()).ledgers;
    expect(none?.state).toBe('todo');
    expect(none?.summary).toMatch(/^0 of \d+ set; the rest use standard names$/);
    const some = byKey(draft({ mapping: { purchase_ledger: 'Purchase Account', voucher_type_names: { sales: 'Sales' } } }));
    expect(some.ledgers?.state).toBe('check');
    expect(ledgerCount({ purchase_ledger: 'Purchase Account', voucher_type_names: { sales: 'Sales' } }).set).toBe(2);
  });
  it('sums options in one line', () => {
    expect(byKey(draft({ mapping: { use_inventory: true, bill_by_bill: false } })).options?.summary).toBe(
      'Inventory on · no bill references · TDS at payment',
    );
  });
});

describe('progressOf', () => {
  it('moves only as steps are visited', () => {
    const steps = companySteps(draft({ mapping: {} }));
    expect(progressOf(steps, new Set<StepKey>())).toEqual({ done: 0, total: 4 });
    expect(progressOf(steps, new Set<StepKey>(['tally', 'details', 'options']))).toEqual({ done: 3, total: 4 });
  });
  it('counts read Tally masters at once', () => {
    expect(progressOf(companySteps(draft({ tallyRead: true })), new Set<StepKey>()).done).toBe(1);
  });
});
