/** The licence screen's seat list: search, filters, counts and sorting (pure, unit-tested). */
import type { SeatHolder, SeatState } from '@invoice-parser/shared-types';
import { matches } from './access';

export type SeatFilterValue = SeatState | 'all';
export type SeatRole = 'all' | 'user' | 'firm_admin';
export type SeatSortColumn = 'seat' | 'name' | 'role' | 'active' | 'since';
export interface SeatSort {
  by: SeatSortColumn;
  desc: boolean;
}

export interface SeatFilter {
  q: string;
  seat: SeatFilterValue;
  role: SeatRole;
  sort: SeatSort;
}

export const DEFAULT_SEAT_FILTER: SeatFilter = { q: '', seat: 'all', role: 'all', sort: { by: 'seat', desc: false } };

export const SEAT_FILTERS: { value: SeatFilterValue; label: string; title?: string }[] = [
  { value: 'all', label: 'Everyone' },
  { value: 'seat', label: 'Holding a seat', title: 'Used the app within the idle time' },
  { value: 'idle', label: 'Signed in, idle', title: 'Signed in, but not used lately: holds no seat until active again' },
  { value: 'out', label: 'Signed out' },
];

export const SEAT_LABEL: Record<SeatState, string> = {
  seat: 'Holding a seat',
  idle: 'Idle',
  out: 'Signed out',
};

export const SEAT_SORTS: { value: string; label: string; sort: SeatSort }[] = [
  { value: 'seat', label: 'Holding a seat first', sort: { by: 'seat', desc: false } },
  { value: '-active', label: 'Last active, newest first', sort: { by: 'active', desc: true } },
  { value: 'active', label: 'Last active, oldest first', sort: { by: 'active', desc: false } },
  { value: 'since', label: 'Signed in longest', sort: { by: 'since', desc: false } },
  { value: 'name', label: 'Name A to Z', sort: { by: 'name', desc: false } },
  { value: 'role', label: 'Role', sort: { by: 'role', desc: false } },
];

export const seatSortValue = (s: SeatSort): string => `${s.desc ? '-' : ''}${s.by}`;
export function seatSortFrom(value: string): SeatSort {
  const desc = value.startsWith('-');
  const by = (desc ? value.slice(1) : value) as SeatSortColumn;
  return ['seat', 'name', 'role', 'active', 'since'].includes(by) ? { by, desc } : DEFAULT_SEAT_FILTER.sort;
}

export const roleName = (r: string): string => (r === 'firm_admin' ? 'Firm Admin' : 'User');

/** "desktop/0.1.0" reads "Desktop app 0.1.0"; a sign-in that gave no name reads "Other program"; anything else as it came. */
export function clientName(c: string): string {
  const m = /^desktop\/(.+)$/.exec(c);
  if (c === 'unknown') return 'Other program';
  return m ? `Desktop app ${m[1]}` : c;
}

/** Search and role (the chips count within these). */
function matchesRest(p: SeatHolder, f: SeatFilter): boolean {
  if (f.q.trim() && !matches(`${p.display_name} ${p.username} ${p.clients.map(clientName).join(' ')}`, f.q)) return false;
  if (f.role !== 'all' && (f.role === 'firm_admin') !== (p.role === 'firm_admin')) return false;
  return true;
}

export function seatCounts(people: readonly SeatHolder[], f: SeatFilter): Record<SeatFilterValue, number> {
  const rest = people.filter((p) => matchesRest(p, f));
  const out = { all: rest.length, seat: 0, idle: 0, out: 0 };
  for (const p of rest) out[p.seat] += 1;
  return out;
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });
const RANK: Record<SeatState, number> = { seat: 0, idle: 1, out: 2 };
const time = (iso: string | null): number => (iso ? Date.parse(iso) : Number.NEGATIVE_INFINITY);

function compare(a: SeatHolder, b: SeatHolder, by: SeatSortColumn): number {
  switch (by) {
    case 'seat':
      return RANK[a.seat] - RANK[b.seat];
    case 'name':
      return collator.compare(a.display_name, b.display_name) || collator.compare(a.username, b.username);
    case 'role':
      return collator.compare(roleName(a.role), roleName(b.role));
    case 'active':
      return time(a.last_active_at) === time(b.last_active_at) ? 0 : time(a.last_active_at) - time(b.last_active_at);
    case 'since':
      return a.signed_in_at && b.signed_in_at ? Date.parse(a.signed_in_at) - Date.parse(b.signed_in_at) : 0;
  }
}

/** The people to show, in order. Ties go most recently active first, then by name. */
export function filterSeats(people: readonly SeatHolder[], f: SeatFilter): SeatHolder[] {
  const shown = people.filter((p) => matchesRest(p, f) && (f.seat === 'all' || p.seat === f.seat));
  const dir = f.sort.desc ? -1 : 1;
  // people not signed in come last whichever way "signed in since" is turned
  const unsigned = (a: SeatHolder, b: SeatHolder): number =>
    f.sort.by === 'since' ? Number(!a.signed_in_at) - Number(!b.signed_in_at) : 0;
  return shown.sort(
    (a, b) => unsigned(a, b) || dir * compare(a, b, f.sort.by) || compare(b, a, 'active') || compare(a, b, 'name') || a.id.localeCompare(b.id),
  );
}

export const isSeatFiltered = (f: SeatFilter): boolean => !!f.q.trim() || f.seat !== 'all' || f.role !== 'all';

/** Clicking a column heading: the same column turns the order round; "last active" starts newest. */
export function toggleSeatSort(current: SeatSort, by: SeatSortColumn): SeatSort {
  if (current.by === by) return { by, desc: !current.desc };
  return { by, desc: by === 'active' };
}
