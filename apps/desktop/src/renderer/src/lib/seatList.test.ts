import type { SeatHolder } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  clientName,
  DEFAULT_SEAT_FILTER,
  filterSeats,
  isSeatFiltered,
  seatCounts,
  seatSortFrom,
  seatSortValue,
  toggleSeatSort,
  type SeatFilter,
} from './seatList';

const person = (id: string, part: Partial<SeatHolder>): SeatHolder => ({
  id,
  username: id,
  display_name: id[0]!.toUpperCase() + id.slice(1),
  role: 'user',
  active: true,
  seat: 'out',
  last_active_at: null,
  signed_in_at: null,
  sign_ins: 0,
  clients: [],
  ...part,
});

const PEOPLE: SeatHolder[] = [
  person('priya', {
    seat: 'seat',
    last_active_at: '2026-12-15T05:00:00Z',
    signed_in_at: '2026-12-15T03:30:00Z',
    sign_ins: 1,
    clients: ['desktop/0.1.0'],
  }),
  person('admin', {
    role: 'firm_admin',
    display_name: 'Demo Admin',
    seat: 'seat',
    last_active_at: '2026-12-15T05:10:00Z',
    signed_in_at: '2026-12-15T04:00:00Z',
    sign_ins: 2,
    clients: ['desktop/0.1.0'],
  }),
  person('rahul', { seat: 'idle', last_active_at: '2026-12-15T02:00:00Z', signed_in_at: '2026-12-15T01:00:00Z', sign_ins: 1 }),
  person('meena', { last_active_at: '2026-12-10T09:00:00Z' }),
  person('kiran', { active: false }),
];

const f = (part: Partial<SeatFilter>): SeatFilter => ({ ...DEFAULT_SEAT_FILTER, ...part });
const ids = (part: Partial<SeatFilter>): string[] => filterSeats(PEOPLE, f(part)).map((p) => p.id);

describe('seat list', () => {
  it('lists seat holders first, most recently active first, then idle, then signed out', () => {
    expect(ids({})).toEqual(['admin', 'priya', 'rahul', 'meena', 'kiran']);
    expect(isSeatFiltered(DEFAULT_SEAT_FILTER)).toBe(false);
  });

  it('filters by seat, role and search, and counts the chips within search and role', () => {
    expect(ids({ seat: 'seat' })).toEqual(['admin', 'priya']);
    expect(ids({ seat: 'idle' })).toEqual(['rahul']);
    expect(ids({ role: 'firm_admin' })).toEqual(['admin']);
    expect(ids({ q: 'desktop app' })).toEqual(['admin', 'priya']);
    expect(ids({ q: 'demo' })).toEqual(['admin']);
    expect(seatCounts(PEOPLE, f({}))).toEqual({ all: 5, seat: 2, idle: 1, out: 2 });
    expect(seatCounts(PEOPLE, f({ role: 'user', seat: 'out' }))).toEqual({ all: 4, seat: 1, idle: 1, out: 2 });
    expect(isSeatFiltered(f({ seat: 'idle' }))).toBe(true);
  });

  it('sorts by last active, name, role and sign-in time; people never signed in stay last', () => {
    expect(ids({ sort: { by: 'active', desc: true } })).toEqual(['admin', 'priya', 'rahul', 'meena', 'kiran']);
    expect(ids({ sort: { by: 'active', desc: false } })).toEqual(['kiran', 'meena', 'rahul', 'priya', 'admin']);
    expect(ids({ sort: { by: 'name', desc: false } })).toEqual(['admin', 'kiran', 'meena', 'priya', 'rahul']);
    expect(ids({ sort: { by: 'role', desc: false } })[0]).toBe('admin');
    expect(ids({ sort: { by: 'since', desc: false } }).slice(0, 3)).toEqual(['rahul', 'priya', 'admin']);
    expect(ids({ sort: { by: 'since', desc: true } }).slice(0, 3)).toEqual(['admin', 'priya', 'rahul']);
    expect(ids({ sort: { by: 'since', desc: true } }).slice(3)).toEqual(['meena', 'kiran']);
  });

  it('round-trips the sort and toggles headings', () => {
    expect(seatSortFrom(seatSortValue({ by: 'active', desc: true }))).toEqual({ by: 'active', desc: true });
    expect(seatSortFrom('nonsense')).toEqual(DEFAULT_SEAT_FILTER.sort);
    expect(toggleSeatSort({ by: 'seat', desc: false }, 'active')).toEqual({ by: 'active', desc: true });
    expect(toggleSeatSort({ by: 'active', desc: true }, 'active')).toEqual({ by: 'active', desc: false });
    expect(toggleSeatSort({ by: 'active', desc: true }, 'name')).toEqual({ by: 'name', desc: false });
  });

  it('names the desktop app plainly', () => {
    expect(clientName('desktop/0.1.0')).toBe('Desktop app 0.1.0');
    expect(clientName('unknown')).toBe('Other program');
    expect(clientName('scanner-pc')).toBe('scanner-pc');
  });
});
