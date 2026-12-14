import type { BackupInfo } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_SORTS,
  DEFAULT_BACKUP_FILTER,
  backupSortFrom,
  filterBackups,
  isBackupFiltered,
  kindCounts,
  kindOf,
  toggleBackupSort,
  type BackupFilter,
} from './backupList';
import { formatDateTime } from './format';

const backup = (stamp: string, label: string, over: Partial<BackupInfo> = {}): BackupInfo => ({
  name: `InvoiceParser-backup-${stamp}-${label}.zip`,
  created_at: `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:00Z`,
  size_bytes: 1000,
  files: 10,
  schema_revision: 'abc',
  ...over,
});

const now = new Date('2026-12-14T18:00:00Z');
const list = [
  backup('20261214-074022', 'auto', { size_bytes: 5_000_000, files: 40 }),
  backup('20261210-120017', 'auto', { size_bytes: 4_000_000, files: 35 }),
  backup('20261208-113250', 'manual', { size_bytes: 3_000_000, files: 40 }),
  backup('20261101-090000', 'pre-upgrade', { size_bytes: 9_000_000, files: 20 }),
];
const f = (over: Partial<BackupFilter>): BackupFilter => ({ ...DEFAULT_BACKUP_FILTER, ...over });
const stamps = (bs: BackupInfo[]): string[] => bs.map((b) => b.name.slice(21, 29));

describe('backup list', () => {
  it('reads how a backup was made from its name', () => {
    expect(list.map((b) => kindOf(b.name))).toEqual(['auto', 'auto', 'manual', 'pre-upgrade']);
    expect(kindOf('InvoiceParser-backup-20261214-074022-weekly.zip')).toBe('other');
    expect(kindOf('something.zip')).toBe('other');
  });

  it('shows the newest first and filters by kind, period and search', () => {
    expect(stamps(filterBackups(list, DEFAULT_BACKUP_FILTER, now))).toEqual(['20261214', '20261210', '20261208', '20261101']);
    expect(stamps(filterBackups(list, f({ kind: 'auto' }), now))).toEqual(['20261214', '20261210']);
    expect(stamps(filterBackups(list, f({ created: '7' }), now))).toEqual(['20261214', '20261210', '20261208']);
    expect(stamps(filterBackups(list, f({ q: 'upgrade' }), now))).toEqual(['20261101']);
    expect(stamps(filterBackups(list, f({ q: '20261208' }), now))).toEqual(['20261208']);
    // the date as the list shows it, in this computer's time
    const shownAs = formatDateTime(list[2]!.created_at).split(' ')[0]!;
    expect(stamps(filterBackups(list, f({ q: shownAs }), now))).toContain('20261208');
  });

  it('counts each chip within the search and period', () => {
    expect(kindCounts(list, DEFAULT_BACKUP_FILTER, now)).toMatchObject({ all: 4, auto: 2, manual: 1, 'pre-upgrade': 1 });
    expect(kindCounts(list, f({ created: 'today', kind: 'manual' }), now)).toMatchObject({ all: 1, auto: 1, manual: 0 });
  });

  it('sorts by size and files; ties stay newest first', () => {
    expect(stamps(filterBackups(list, f({ sort: { by: 'size', desc: true } }), now))).toEqual([
      '20261101',
      '20261214',
      '20261210',
      '20261208',
    ]);
    expect(stamps(filterBackups(list, f({ sort: { by: 'files', desc: true } }), now))).toEqual([
      '20261214',
      '20261208',
      '20261210',
      '20261101',
    ]);
  });

  it('keeps the sort list, headings and clear state in step', () => {
    for (const o of BACKUP_SORTS) expect(backupSortFrom(o.value)).toEqual(o.sort);
    expect(backupSortFrom('nope')).toEqual(DEFAULT_BACKUP_FILTER.sort);
    expect(toggleBackupSort(DEFAULT_BACKUP_FILTER.sort, 'created')).toEqual({ by: 'created', desc: false });
    expect(toggleBackupSort(DEFAULT_BACKUP_FILTER.sort, 'size')).toEqual({ by: 'size', desc: true });
    expect(isBackupFiltered(f({ sort: { by: 'size', desc: false } }))).toBe(false);
    expect(isBackupFiltered(f({ kind: 'auto' }))).toBe(true);
  });
});
