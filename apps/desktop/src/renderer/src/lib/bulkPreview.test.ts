import type { ImportedPerson } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ROW_FILTER, filterRows, isRowFiltered, rowCounts, type RowFilter } from './bulkPreview';

const person = (row: number, username: string, display_name: string, part: Partial<ImportedPerson> = {}): ImportedPerson => ({
  row,
  username,
  display_name,
  role: 'user',
  company_ids: [],
  totp_required: false,
  password: null,
  problems: [],
  ...part,
});

const PEOPLE = [
  person(2, 'ravi', 'Ravi Kumar'),
  person(3, 'asha', 'Asha Mehta', { role: 'firm_admin' }),
  person(4, 'ravi', 'Ravi Shah', { problems: ['The username ravi is used twice in the file.'] }),
  person(5, '', 'No Name', { role: null, problems: ['Username is empty.', 'Role not understood.'] }),
];
const rows = (part: Partial<RowFilter>): (number | null)[] =>
  filterRows(PEOPLE, { ...DEFAULT_ROW_FILTER, ...part }).map((x) => x.p.row);

describe('bulk user preview', () => {
  it('keeps the file order and counts ready rows and rows to fix', () => {
    expect(rows({})).toEqual([2, 3, 4, 5]);
    expect(rowCounts(PEOPLE, '')).toEqual({ all: 4, ready: 2, fix: 2 });
    expect(rowCounts(PEOPLE, 'ravi')).toEqual({ all: 2, ready: 1, fix: 1 });
    expect(isRowFiltered(DEFAULT_ROW_FILTER)).toBe(false);
  });

  it('shows only rows to fix or ready, found by name, username or problem', () => {
    expect(rows({ state: 'fix' })).toEqual([4, 5]);
    expect(rows({ state: 'ready' })).toEqual([2, 3]);
    expect(rows({ q: 'twice' })).toEqual([4]);
    expect(rows({ q: 'mehta' })).toEqual([3]);
    expect(isRowFiltered({ ...DEFAULT_ROW_FILTER, state: 'fix' })).toBe(true);
  });

  it('sorts by name, username or role, ties in file order', () => {
    expect(rows({ order: 'name' })).toEqual([3, 5, 2, 4]);
    expect(rows({ order: 'username' })).toEqual([5, 3, 2, 4]);
    expect(rows({ order: 'role' })).toEqual([3, 2, 4, 5]);
  });
});
