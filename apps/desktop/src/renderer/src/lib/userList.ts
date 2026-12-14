/** Finding people in the user list: search, filters, status counts and sorting (pure, unit-tested). */
import type { User } from '@invoice-parser/shared-types';
import { matches } from './access';

export type RoleFilter = 'all' | 'user' | 'firm_admin';
export type StatusFilter = 'all' | 'active' | 'off' | 'totp_on' | 'totp_pending' | 'must_change';
export type SortColumn = 'name' | 'username' | 'role' | 'status' | 'last';
export interface UserSort {
  by: SortColumn;
  desc: boolean;
}

export interface UserFilter {
  q: string;
  role: RoleFilter;
  /** '' every company; 'none' people with no company yet; otherwise a company id (Firm Admins see every one). */
  company: string;
  status: StatusFilter;
  sort: UserSort;
}

export const NO_COMPANY = 'none';
export const DEFAULT_FILTER: UserFilter = { q: '', role: 'all', company: '', status: 'all', sort: { by: 'name', desc: false } };

export const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'off', label: 'Switched off' },
  { value: 'totp_on', label: 'Two-step on' },
  { value: 'totp_pending', label: 'Two-step not set up' },
  { value: 'must_change', label: 'Must change password' },
];

export const SORTS: { value: string; label: string; sort: UserSort }[] = [
  { value: 'name', label: 'Name (A–Z)', sort: { by: 'name', desc: false } },
  { value: '-name', label: 'Name (Z–A)', sort: { by: 'name', desc: true } },
  { value: 'username', label: 'Username (A–Z)', sort: { by: 'username', desc: false } },
  { value: '-last', label: 'Last sign-in (newest)', sort: { by: 'last', desc: true } },
  { value: 'last', label: 'Last sign-in (oldest, never first)', sort: { by: 'last', desc: false } },
  { value: '-role', label: 'Role (Firm Admin first)', sort: { by: 'role', desc: true } },
  { value: 'status', label: 'Status (switched off first)', sort: { by: 'status', desc: false } },
];

export const sortValue = (s: UserSort): string => `${s.desc ? '-' : ''}${s.by}`;
export function sortFrom(value: string): UserSort {
  const desc = value.startsWith('-');
  const by = (desc ? value.slice(1) : value) as SortColumn;
  return ['name', 'username', 'role', 'status', 'last'].includes(by) ? { by, desc } : DEFAULT_FILTER.sort;
}

const isAdmin = (u: User): boolean => u.role === 'firm_admin';

function hasStatus(u: User, s: StatusFilter): boolean {
  switch (s) {
    case 'all':
      return true;
    case 'active':
      return u.active;
    case 'off':
      return !u.active;
    case 'totp_on':
      return u.totp_enabled;
    case 'totp_pending':
      return u.totp_required && !u.totp_enabled;
    case 'must_change':
      return u.must_change_password;
  }
}

/** Search, role and company (not status: the status chips count within these). */
function matchesRest(u: User, f: UserFilter): boolean {
  if (f.q.trim() && !matches(`${u.display_name} ${u.username}`, f.q)) return false;
  if (f.role !== 'all' && (f.role === 'firm_admin') !== isAdmin(u)) return false;
  if (f.company === NO_COMPANY) return !isAdmin(u) && !(u.company_ids ?? []).length;
  if (f.company) return isAdmin(u) || u.company_ids == null || u.company_ids.includes(f.company);
  return true;
}

/** How many people each status chip would show, with the other filters applied. */
export function statusCounts(users: readonly User[], f: UserFilter): Record<StatusFilter, number> {
  const rest = users.filter((u) => matchesRest(u, f));
  const out = {} as Record<StatusFilter, number>;
  for (const s of STATUS_FILTERS) out[s.value] = rest.filter((u) => hasStatus(u, s.value)).length;
  return out;
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });

function compare(a: User, b: User, by: SortColumn): number {
  switch (by) {
    case 'name':
      return collator.compare(a.display_name, b.display_name);
    case 'username':
      return collator.compare(a.username, b.username);
    case 'role':
      return Number(isAdmin(a)) - Number(isAdmin(b));
    case 'status':
      return Number(a.active) - Number(b.active);
    case 'last':
      // never signed in counts as the oldest
      return (a.last_login_at ? Date.parse(a.last_login_at) : 0) - (b.last_login_at ? Date.parse(b.last_login_at) : 0);
  }
}

/** The people to show, in order. Ties keep name order, so the list never jumps about. */
export function filterUsers(users: readonly User[], f: UserFilter): User[] {
  const shown = users.filter((u) => matchesRest(u, f) && hasStatus(u, f.status));
  const dir = f.sort.desc ? -1 : 1;
  return shown.sort((a, b) => dir * compare(a, b, f.sort.by) || compare(a, b, 'name') || compare(a, b, 'username'));
}

export const isFiltered = (f: UserFilter): boolean =>
  !!f.q.trim() || f.role !== 'all' || f.company !== '' || f.status !== 'all';

/** Clicking a column heading: the same column turns the order round, another starts in its natural order. */
export function toggleSort(current: UserSort, by: SortColumn): UserSort {
  if (current.by === by) return { by, desc: !current.desc };
  return { by, desc: by === 'last' || by === 'role' };
}

export function ariaSort<C extends string>(current: { by: C; desc: boolean }, by: C): 'ascending' | 'descending' | 'none' {
  if (current.by !== by) return 'none';
  return current.desc ? 'descending' : 'ascending';
}
