import type { CreatedUser, ImportedPerson } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { handoutText, personCompanies, roleText, summarise, summaryText, toBulk } from './userImport';

const person = (over: Partial<ImportedPerson> = {}): ImportedPerson => ({
  row: 2,
  username: 'priya',
  display_name: 'Priya Shah',
  role: 'user',
  company_ids: ['c1'],
  totp_required: false,
  password: null,
  problems: [],
  ...over,
});
const companies = [
  { id: 'c1', name: 'Shree Ganesh' },
  { id: 'c2', name: 'Maharashtra Traders' },
];

describe('importing users', () => {
  it('counts who is ready', () => {
    const s = summarise([person(), person({ row: 3, problems: ['Full name is empty.'] }), person({ row: 4 })]);
    expect(s).toEqual({ total: 3, ready: 2, withProblems: 1 });
    expect(summaryText(s)).toBe('2 of 3 people ready; 1 has a problem');
    expect(summaryText(summarise([person()]))).toBe('1 person ready to create');
    expect(summaryText({ total: 4, ready: 1, withProblems: 3 })).toBe('1 of 4 people ready; 3 have problems');
  });

  it('sends nothing while any row has a problem', () => {
    expect(toBulk([person(), person({ problems: ['x'] })])).toBeNull();
    expect(toBulk([person({ role: null })])).toBeNull();
    expect(toBulk([])).toBeNull();
  });

  it('sends every person, a Firm Admin without companies', () => {
    const bulk = toBulk([person(), person({ username: 'neha', role: 'firm_admin', company_ids: ['c2'] })]);
    expect(bulk?.map((b) => [b.username, b.role, b.company_ids])).toEqual([
      ['priya', 'user', ['c1']],
      ['neha', 'firm_admin', []],
    ]);
  });

  it('describes roles and companies', () => {
    expect(roleText('firm_admin')).toBe('Firm Admin');
    expect(roleText('user')).toBe('User');
    expect(roleText(null)).toBe('—');
    expect(personCompanies(person({ role: 'firm_admin' }), companies)).toBe('Every company');
    expect(personCompanies(person({ company_ids: ['c2', 'c1'] }), companies)).toBe('Shree Ganesh and Maharashtra Traders');
    expect(personCompanies(person({ company_ids: [] }), companies)).toBe('No companies yet');
  });

  it('makes a list that pastes into Excel', () => {
    const made = [
      { display_name: 'Priya Shah', username: 'priya', temporary_password: 'abcd-efgh-jkmn' },
    ] as CreatedUser[];
    expect(handoutText(made)).toBe('Full name\tUsername\tTemporary password\nPriya Shah\tpriya\tabcd-efgh-jkmn');
  });
});
