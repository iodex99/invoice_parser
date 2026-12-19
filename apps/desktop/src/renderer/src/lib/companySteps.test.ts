import { describe, expect, it } from 'vitest';
import { companySteps, gstinProblem, ledgerCount, optionsSummary, progressOf, type CompanyDraftView, type StepKey } from './companySteps';

const draft = (over: Partial<CompanyDraftView> = {}): CompanyDraftView => ({
  name: 'Maharashtra Demo Traders',
  gstins: ['27AAKFM4521Q1ZR'],
  tallyRead: false,
  transactionsRead: false,
  openQuestions: 0,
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
  it('starts with the company, then the Tally files, then ledger names', () => {
    expect(companySteps(draft()).map((s) => s.key)).toEqual(['details', 'tally', 'ledgers']);
  });
  it('asks for the name first and flags a bad or missing GSTIN', () => {
    expect(byKey(draft({ name: ' ' })).details).toMatchObject({ state: 'todo', summary: 'Name and GSTIN' });
    expect(byKey(draft({ gstins: ['27AAKFM4521Q1ZS'] })).details).toMatchObject({ state: 'check', summary: 'Check the GSTIN' });
    expect(byKey(draft({ gstins: [] })).details).toMatchObject({ state: 'check', summary: 'No GSTIN yet' });
    expect(byKey(draft()).details).toMatchObject({ state: 'done', summary: '27AAKFM4521Q1ZR' });
  });
  it('keeps the Tally files optional, says what was read and counts open questions', () => {
    expect(byKey(draft()).tally).toMatchObject({ state: 'optional', summary: 'Optional' });
    expect(byKey(draft({ tallyRead: true })).tally).toMatchObject({ state: 'done', summary: 'Masters only' });
    const both = draft({ tallyRead: true, transactionsRead: true });
    expect(byKey(both).tally).toMatchObject({ state: 'done', summary: 'Masters and transactions' });
    expect(byKey({ ...both, openQuestions: 2 }).tally).toMatchObject({ state: 'check', summary: '2 questions to answer' });
  });
  it('never blocks on ledger names: empty ones use the standard names', () => {
    expect(byKey(draft()).ledgers).toMatchObject({ state: 'done', summary: 'Standard names' });
    const m = { purchase_ledger: 'Purchase Account', voucher_type_names: { sales: 'Sales' } };
    expect(ledgerCount(m).set).toBe(2);
    expect(byKey(draft({ mapping: m })).ledgers?.summary).toBe(`2 of ${ledgerCount(m).total} filled in`);
  });
  it('sums the settings in a few words', () => {
    expect(optionsSummary({})).toBe('Accounts only · bill-wise');
    expect(optionsSummary({ use_inventory: true, bill_by_bill: false, deduct_tds: true })).toBe('Stock items · no bills · TDS');
  });
});

describe('progressOf', () => {
  it('moves as steps are seen', () => {
    const steps = companySteps(draft());
    expect(progressOf(steps, new Set<StepKey>())).toEqual({ done: 0, total: 3 });
    expect(progressOf(steps, new Set<StepKey>(['details', 'tally']))).toEqual({ done: 2, total: 3 });
  });
  it('does not count the company step until it has a name', () => {
    expect(progressOf(companySteps(draft({ name: '' })), new Set<StepKey>(['details'])).done).toBe(0);
  });
});
