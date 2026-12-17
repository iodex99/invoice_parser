import type { Company } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  COMPANY_SORTS,
  DEFAULT_COMPANY_FILTER,
  NO_STATE,
  ONLY_ADMINS,
  companiesChanged,
  companySortFrom,
  companySortValue,
  filterCompanies,
  isCompanyFiltered,
  setupCounts,
  setupOf,
  stateLabel,
  stateOf,
  statesIn,
  toggleCompanySort,
  type CompanyFilter,
} from './companyList';
import { LEDGER_SECTIONS, VOUCHER_TYPES } from './ledger';
import { ariaSort } from './userList';

const allNames: Record<string, unknown> = {
  ...Object.fromEntries(LEDGER_SECTIONS.flatMap((s) => s.fields.map((f) => [f.key, 'Ledger']))),
  voucher_type_names: Object.fromEntries(VOUCHER_TYPES.map((t) => [t.key, 'Type'])),
};

const company = (over: Partial<Company>): Company => ({
  id: over.name ?? 'x',
  name: 'X',
  gstins: [],
  aliases: [],
  pans: [],
  state_code: null,
  ledger_mapping: {},
  settings: { received_credit_note_as: 'debit_note' } as Company['settings'],
  archived: false,
  tally_masters: null,
  added_masters: [],
  people: [],
  version: 1,
  ...over,
});

const list = [
  company({ name: 'Shree Ganesh Trading Co.', gstins: ['27AAPFU0939F1ZV'], aliases: ['SGT'], people: ['priya', 'rahul'],
    tally_masters: { imported_at: '2026-12-10T10:00:00Z', counts: {} } }),
  company({ name: 'Annapurna Foods', gstins: ['24AAACA1234A1Z5'], ledger_mapping: { sales_ledger: 'Sales GST' }, people: ['priya'] }),
  company({ name: 'kaveri textiles', state_code: '29', ledger_mapping: allNames }),
  company({ name: 'Blue Lotus Clinic', pans: ['ABCPL1234D'] }),
];

const f = (over: Partial<CompanyFilter>): CompanyFilter => ({ ...DEFAULT_COMPANY_FILTER, ...over });
const names = (cs: Company[]): string[] => cs.map((c) => c.name);

describe('company list', () => {
  it('reads the setup as the Tally setup column shows it', () => {
    expect(list.map(setupOf)).toEqual(['tally', 'partial', 'filled', 'standard']);
  });

  it('takes the state from the state code, else the first GSTIN', () => {
    expect(list.map(stateOf)).toEqual(['27', '24', '29', null]);
    expect(stateLabel('27')).toBe('27 Maharashtra');
    expect(stateLabel('99')).toBe('99');
    expect(statesIn(list)).toEqual(['24', '27', '29', NO_STATE]);
  });

  it('sorts by name by default, any case, ties by id', () => {
    expect(names(filterCompanies(list, DEFAULT_COMPANY_FILTER))).toEqual([
      'Annapurna Foods',
      'Blue Lotus Clinic',
      'kaveri textiles',
      'Shree Ganesh Trading Co.',
    ]);
  });

  it('searches the name, other names, GSTINs and PANs by every word', () => {
    expect(names(filterCompanies(list, f({ q: 'sgt' })))).toEqual(['Shree Ganesh Trading Co.']);
    expect(names(filterCompanies(list, f({ q: '24aaaca' })))).toEqual(['Annapurna Foods']);
    expect(names(filterCompanies(list, f({ q: 'abcpl1234d' })))).toEqual(['Blue Lotus Clinic']);
    expect(names(filterCompanies(list, f({ q: 'lotus clinic' })))).toEqual(['Blue Lotus Clinic']);
    expect(filterCompanies(list, f({ q: 'lotus foods' }))).toEqual([]);
  });

  it('filters by state, including companies with none', () => {
    expect(names(filterCompanies(list, f({ state: '27' })))).toEqual(['Shree Ganesh Trading Co.']);
    expect(names(filterCompanies(list, f({ state: NO_STATE })))).toEqual(['Blue Lotus Clinic']);
  });

  it('filters by who works on it', () => {
    expect(names(filterCompanies(list, f({ person: 'rahul' })))).toEqual(['Shree Ganesh Trading Co.']);
    expect(names(filterCompanies(list, f({ person: 'priya' })))).toEqual(['Annapurna Foods', 'Shree Ganesh Trading Co.']);
    expect(names(filterCompanies(list, f({ person: ONLY_ADMINS })))).toEqual(['Blue Lotus Clinic', 'kaveri textiles']);
    // people is null for everyone but Firm Admins, who never see this filter
    expect(filterCompanies([company({ name: 'A', people: null })], f({ person: ONLY_ADMINS }))).toHaveLength(1);
  });

  it('counts each setup chip within the other filters', () => {
    expect(setupCounts(list, DEFAULT_COMPANY_FILTER)).toEqual({ all: 4, tally: 1, filled: 1, partial: 1, standard: 1 });
    expect(setupCounts(list, f({ person: 'priya', setup: 'standard' }))).toEqual({
      all: 2,
      tally: 1,
      filled: 0,
      partial: 1,
      standard: 0,
    });
    expect(names(filterCompanies(list, f({ setup: 'partial' })))).toEqual(['Annapurna Foods']);
  });

  it('sorts by setup, state and people', () => {
    expect(names(filterCompanies(list, f({ sort: { by: 'setup', desc: false } })))).toEqual([
      'Blue Lotus Clinic',
      'Annapurna Foods',
      'kaveri textiles',
      'Shree Ganesh Trading Co.',
    ]);
    expect(names(filterCompanies(list, f({ sort: { by: 'state', desc: false } })))).toEqual([
      'Annapurna Foods',
      'Shree Ganesh Trading Co.',
      'kaveri textiles',
      'Blue Lotus Clinic',
    ]);
    // ties (no people) stay in name order even when turned round
    expect(names(filterCompanies(list, f({ sort: { by: 'people', desc: true } })))).toEqual([
      'Shree Ganesh Trading Co.',
      'Annapurna Foods',
      'Blue Lotus Clinic',
      'kaveri textiles',
    ]);
  });

  it('keeps the sort list, headings and clear state in step', () => {
    for (const o of COMPANY_SORTS) expect(companySortFrom(o.value)).toEqual(o.sort);
    expect(companySortValue({ by: 'setup', desc: true })).toBe('-setup');
    expect(companySortFrom('nonsense')).toEqual(DEFAULT_COMPANY_FILTER.sort);
    const s = toggleCompanySort(DEFAULT_COMPANY_FILTER.sort, 'name');
    expect(s).toEqual({ by: 'name', desc: true });
    expect(toggleCompanySort(s, 'state')).toEqual({ by: 'state', desc: false });
    expect(ariaSort(s, 'name')).toBe('descending');
    expect(ariaSort(s, 'state')).toBe('none');
    expect(isCompanyFiltered(DEFAULT_COMPANY_FILTER)).toBe(false);
    expect(isCompanyFiltered(f({ sort: { by: 'people', desc: true } }))).toBe(false);
    expect(isCompanyFiltered(f({ state: NO_STATE }))).toBe(true);
  });
});

describe('reloading the company list', () => {
  it('sees a company added, removed, renamed or changed elsewhere, and nothing else', () => {
    const a = company({ name: 'A' });
    const b = company({ name: 'B' });
    expect(companiesChanged([a], [a])).toBe(false);
    expect(companiesChanged([a], [{ ...a }])).toBe(false);
    expect(companiesChanged([a], [a, b])).toBe(true);
    expect(companiesChanged([a, b], [a])).toBe(true);
    expect(companiesChanged([a], [{ ...a, name: 'A Traders' }])).toBe(true);
    expect(companiesChanged([a], [{ ...a, version: 2 }])).toBe(true);
  });
});
