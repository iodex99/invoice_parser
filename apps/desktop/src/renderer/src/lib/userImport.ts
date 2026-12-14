/**
 * Adding many people from a spreadsheet (pure, unit-tested): what the preview says and what is sent to create them.
 * The service reads and checks the file; these helpers only describe the result.
 */
import type { CreatedUser, ImportedPerson, Role } from '@invoice-parser/shared-types';
import { companiesSummary, type Named } from './access';

export const TEMPLATE_COLUMNS: { name: string; what: string }[] = [
  { name: 'Username', what: 'lowercase, e.g. priya.shah' },
  { name: 'Full name', what: 'as shown in the app' },
  { name: 'Role', what: 'User or Firm Admin (empty: User)' },
  { name: 'Companies', what: 'names separated by ; or All' },
  { name: 'Temporary password', what: 'leave empty: the app makes one' },
  { name: 'Require two-step', what: 'Yes or No (empty: No)' },
];

export interface ImportSummary {
  total: number;
  ready: number;
  withProblems: number;
}

export function summarise(people: readonly ImportedPerson[]): ImportSummary {
  const withProblems = people.filter((p) => p.problems.length > 0).length;
  return { total: people.length, ready: people.length - withProblems, withProblems };
}

/** "5 people ready", "4 of 5 people ready; 1 has a problem". */
export function summaryText(s: ImportSummary): string {
  const people = (n: number): string => `${n} ${n === 1 ? 'person' : 'people'}`;
  if (!s.withProblems) return `${people(s.total)} ready to create`;
  const has = s.withProblems === 1 ? '1 has a problem' : `${s.withProblems} have problems`;
  return `${s.ready} of ${people(s.total)} ready; ${has}`;
}

export const roleText = (r: Role | null): string => (r === 'firm_admin' ? 'Firm Admin' : r ? 'User' : '—');

export function personCompanies(p: Pick<ImportedPerson, 'role' | 'company_ids'>, companies: readonly Named[]): string {
  return companiesSummary(p.role === 'firm_admin' ? null : p.company_ids, companies);
}

export interface BulkUser {
  row: number | null;
  username: string;
  display_name: string;
  role: Role;
  password: string | null;
  totp_required: boolean;
  company_ids: string[];
}

/** What to send to create these people, or null while any of them has a problem (all are created or none). */
export function toBulk(people: readonly ImportedPerson[]): BulkUser[] | null {
  if (!people.length || people.some((p) => p.problems.length > 0 || p.role === null)) return null;
  return people.map((p) => ({
    row: p.row,
    username: p.username,
    display_name: p.display_name,
    role: p.role as Role,
    password: p.password,
    totp_required: p.totp_required,
    company_ids: p.role === 'firm_admin' ? [] : p.company_ids,
  }));
}

/** The list to hand out: one line per person, tab-separated so it pastes into Excel as columns. */
export function handoutText(created: readonly CreatedUser[]): string {
  const lines = created.map((u) => [u.display_name, u.username, u.temporary_password].join('\t'));
  return ['Full name\tUsername\tTemporary password', ...lines].join('\n');
}
