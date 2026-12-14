/** Finding backups in the backup list: search, filters, counts and sorting (pure, unit-tested). */
import type { BackupInfo } from '@invoice-parser/shared-types';
import { matches } from './access';
import { formatDateTime } from './format';
import { createdWithin, type CreatedFilter } from './period';

export { CREATED_FILTERS, type CreatedFilter } from './period';

/** How a backup was made, from the end of its file name. */
export type BackupKind = 'auto' | 'manual' | 'pre-upgrade' | 'other';
export type KindFilter = 'all' | BackupKind;
export type BackupSortColumn = 'created' | 'size' | 'files';
export interface BackupSort {
  by: BackupSortColumn;
  desc: boolean;
}

export interface BackupFilter {
  q: string;
  kind: KindFilter;
  created: CreatedFilter;
  sort: BackupSort;
}

export const DEFAULT_BACKUP_FILTER: BackupFilter = { q: '', kind: 'all', created: 'any', sort: { by: 'created', desc: true } };

export const KIND_LABEL: Record<BackupKind, string> = {
  auto: 'Automatic',
  manual: 'Back up now',
  'pre-upgrade': 'Before an upgrade',
  other: 'Other',
};

export const KIND_FILTERS: { value: KindFilter; label: string; title?: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'auto', label: 'Automatic', title: 'Made on schedule; only the most recent are kept' },
  { value: 'manual', label: 'Back up now', title: 'Made with Back up now or by the server command; never pruned' },
  { value: 'pre-upgrade', label: 'Before an upgrade', title: 'Made by the server command before an upgrade' },
];

export const BACKUP_SORTS: { value: string; label: string; sort: BackupSort }[] = [
  { value: '-created', label: 'Newest first', sort: { by: 'created', desc: true } },
  { value: 'created', label: 'Oldest first', sort: { by: 'created', desc: false } },
  { value: '-size', label: 'Largest first', sort: { by: 'size', desc: true } },
  { value: 'size', label: 'Smallest first', sort: { by: 'size', desc: false } },
  { value: '-files', label: 'Most files', sort: { by: 'files', desc: true } },
];

export const backupSortValue = (s: BackupSort): string => `${s.desc ? '-' : ''}${s.by}`;
export function backupSortFrom(value: string): BackupSort {
  const desc = value.startsWith('-');
  const by = (desc ? value.slice(1) : value) as BackupSortColumn;
  return ['created', 'size', 'files'].includes(by) ? { by, desc } : DEFAULT_BACKUP_FILTER.sort;
}

/** "InvoiceParser-backup-20261214-074022-auto.zip" → auto. */
export function kindOf(name: string): BackupKind {
  const label = /-\d{8}-\d{6}-([a-z-]+)\.zip$/i.exec(name)?.[1]?.toLowerCase();
  return label === 'auto' || label === 'manual' || label === 'pre-upgrade' ? label : 'other';
}

/** The name, how it was made, and the date and time as the list shows them (the name's stamp is in UTC). */
function matchesRest(b: BackupInfo, f: BackupFilter, now: Date): boolean {
  if (f.q.trim() && !matches(`${b.name} ${KIND_LABEL[kindOf(b.name)]} ${formatDateTime(b.created_at)}`, f.q)) return false;
  return createdWithin(b.created_at, f.created, now);
}

const hasKind = (b: BackupInfo, k: KindFilter): boolean => k === 'all' || kindOf(b.name) === k;

/** How many backups each chip would show, with the search and period applied. */
export function kindCounts(backups: readonly BackupInfo[], f: BackupFilter, now: Date = new Date()): Record<KindFilter, number> {
  const rest = backups.filter((b) => matchesRest(b, f, now));
  const out = { other: 0 } as Record<KindFilter, number>;
  for (const k of KIND_FILTERS) out[k.value] = rest.filter((b) => hasKind(b, k.value)).length;
  return out;
}

function compare(a: BackupInfo, b: BackupInfo, by: BackupSortColumn): number {
  switch (by) {
    case 'created':
      return Date.parse(a.created_at) - Date.parse(b.created_at);
    case 'size':
      return a.size_bytes - b.size_bytes;
    case 'files':
      return a.files - b.files;
  }
}

/** The backups to show, in order. Ties go newest first. */
export function filterBackups(backups: readonly BackupInfo[], f: BackupFilter, now: Date = new Date()): BackupInfo[] {
  const shown = backups.filter((b) => matchesRest(b, f, now) && hasKind(b, f.kind));
  const dir = f.sort.desc ? -1 : 1;
  return shown.sort((a, b) => dir * compare(a, b, f.sort.by) || compare(b, a, 'created') || a.name.localeCompare(b.name));
}

export const isBackupFiltered = (f: BackupFilter): boolean => !!f.q.trim() || f.kind !== 'all' || f.created !== 'any';

/** Clicking a column heading: the same column turns the order round; another starts biggest or newest first. */
export function toggleBackupSort(current: BackupSort, by: BackupSortColumn): BackupSort {
  return current.by === by ? { by, desc: !current.desc } : { by, desc: true };
}
