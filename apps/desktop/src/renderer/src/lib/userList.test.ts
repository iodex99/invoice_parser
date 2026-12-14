import type { User } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FILTER,
  NO_COMPANY,
  SORTS,
  ariaSort,
  filterUsers,
  isFiltered,
  sortFrom,
  sortValue,
  statusCounts,
  toggleSort,
  type UserFilter,
} from './userList';

const user = (over: Partial<User>): User => ({
  id: over.username ?? 'x',
  username: 'x',
  display_name: 'X',
  role: 'user',
  active: true,
  totp_enabled: false,
  totp_required: false,
  totp_setup_required: false,
  must_change_password: false,
  permissions: [],
  last_login_at: null,
  recovery_codes_left: null,
  company_ids: [],
  ...over,
});

const people = [
  user({ username: 'admin', display_name: 'Demo Admin', role: 'firm_admin', company_ids: null, totp_enabled: true,
    last_login_at: '2026-12-14T15:00:00Z' }),
  user({ username: 'priya', display_name: 'Priya Shah', company_ids: ['c1', 'c2'], last_login_at: '2026-12-14T10:00:00Z' }),
  user({ username: 'rahul', display_name: 'rahul', company_ids: ['c2'], active: false, last_login_at: '2026-12-01T10:00:00Z' }),
  user({ username: 'anita', display_name: 'Anita Desai', must_change_password: true, totp_required: true }),
  user({ username: 'old', display_name: 'Old Reviewer', role: 'reviewer', company_ids: ['c1'] }),
];
const f = (over: Partial<UserFilter>): UserFilter => ({ ...DEFAULT_FILTER, ...over });
const names = (u: User[]): string[] => u.map((x) => x.username);

describe('the user list', () => {
  it('sorts by name by default, ignoring case', () => {
    expect(names(filterUsers(people, DEFAULT_FILTER))).toEqual(['anita', 'admin', 'old', 'priya', 'rahul']);
  });

  it('searches names and usernames by every word', () => {
    expect(names(filterUsers(people, f({ q: 'shah' })))).toEqual(['priya']);
    expect(names(filterUsers(people, f({ q: 'ADMIN demo' })))).toEqual(['admin']);
    expect(filterUsers(people, f({ q: 'nobody' }))).toEqual([]);
  });

  it('filters by role (an old Reviewer is a User)', () => {
    expect(names(filterUsers(people, f({ role: 'firm_admin' })))).toEqual(['admin']);
    expect(names(filterUsers(people, f({ role: 'user' })))).toEqual(['anita', 'old', 'priya', 'rahul']);
  });

  it('filters by company: who sees it, Firm Admins included; or nobody yet', () => {
    expect(names(filterUsers(people, f({ company: 'c2' })))).toEqual(['admin', 'priya', 'rahul']);
    expect(names(filterUsers(people, f({ company: NO_COMPANY })))).toEqual(['anita']);
  });

  it('filters by status and counts each status within the other filters', () => {
    expect(names(filterUsers(people, f({ status: 'off' })))).toEqual(['rahul']);
    expect(names(filterUsers(people, f({ status: 'totp_pending' })))).toEqual(['anita']);
    expect(names(filterUsers(people, f({ status: 'totp_on' })))).toEqual(['admin']);
    expect(names(filterUsers(people, f({ status: 'must_change' })))).toEqual(['anita']);
    expect(statusCounts(people, DEFAULT_FILTER)).toEqual({
      all: 5, active: 4, off: 1, totp_on: 1, totp_pending: 1, must_change: 1,
    });
    expect(statusCounts(people, f({ company: 'c2', status: 'off' })).active).toBe(2);
  });

  it('sorts by last sign-in, never signed in counting as oldest', () => {
    expect(names(filterUsers(people, f({ sort: { by: 'last', desc: true } })))).toEqual([
      'admin', 'priya', 'rahul', 'anita', 'old',
    ]);
    expect(names(filterUsers(people, f({ sort: { by: 'last', desc: false } }))).slice(0, 2)).toEqual(['anita', 'old']);
  });

  it('sorts by role and status, ties by name', () => {
    expect(names(filterUsers(people, f({ sort: { by: 'role', desc: true } })))[0]).toBe('admin');
    expect(names(filterUsers(people, f({ sort: { by: 'status', desc: false } })))).toEqual([
      'rahul', 'anita', 'admin', 'old', 'priya',
    ]);
  });

  it('turns column headings into sorts', () => {
    expect(toggleSort({ by: 'name', desc: false }, 'name')).toEqual({ by: 'name', desc: true });
    expect(toggleSort({ by: 'name', desc: false }, 'last')).toEqual({ by: 'last', desc: true });
    expect(toggleSort({ by: 'last', desc: true }, 'status')).toEqual({ by: 'status', desc: false });
    expect(ariaSort({ by: 'last', desc: true }, 'last')).toBe('descending');
    expect(ariaSort({ by: 'last', desc: true }, 'name')).toBe('none');
  });

  it('reads and writes the sort choice', () => {
    for (const s of SORTS) expect(sortFrom(s.value)).toEqual(s.sort);
    for (const s of SORTS) expect(sortValue(s.sort)).toBe(s.value);
    expect(sortFrom('nonsense')).toEqual(DEFAULT_FILTER.sort);
  });

  it('knows when anything is filtered', () => {
    expect(isFiltered(DEFAULT_FILTER)).toBe(false);
    expect(isFiltered(f({ sort: { by: 'last', desc: true } }))).toBe(false);
    expect(isFiltered(f({ q: ' ' }))).toBe(false);
    expect(isFiltered(f({ status: 'off' }))).toBe(true);
  });
});
