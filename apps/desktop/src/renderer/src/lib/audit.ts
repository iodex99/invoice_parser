/** Readable audit entries: action names and details for people, not developers (pure, unit-tested). */
import { ITEM_COLUMNS } from './fields';

const ITEM_LABEL: Record<string, string> = Object.fromEntries(ITEM_COLUMNS.map((c) => [c.key, c.label]));

export const ACTION_LABEL: Record<string, string> = {
  'setup.first_admin': 'First administrator created',
  'auth.login': 'Signed in',
  'auth.logout': 'Signed out',
  'auth.login_failed': 'Sign-in failed',
  'auth.mfa_failed': 'Two-step code wrong',
  'auth.locked': 'Account locked after failed sign-ins',
  'auth.password_changed': 'Changed own password',
  'auth.totp_enabled': 'Turned on two-step sign-in',
  'auth.totp_disabled': 'Turned off two-step sign-in',
  'user.created': 'User created',
  'user.updated': 'User changed',
  'user.password_reset': 'Password reset by admin',
  'user.totp_reset': 'Two-step sign-in reset by admin',
  'company.created': 'Company created',
  'company.updated': 'Company changed',
  'batch.created': 'Batch created',
  'batch.files_added': 'Files uploaded',
  'document.edited': 'Fields corrected',
  'document.approved': 'Approved',
  'document.bulk_approved': 'Approved in bulk',
  'document.rejected': 'Rejected',
  'document.excluded': 'Excluded (not a voucher)',
  'document.marked_duplicate': 'Marked as duplicate',
  'document.reopened': 'Reopened',
  'document.retried': 'Sent for reading again',
  'document.split': 'Pages split into two invoices',
  'document.joined': 'Pages joined into one invoice',
  'document.joined_away': 'Entry removed: its pages were joined to another',
  'document.deleted': 'Document deleted',
  'export.created': 'Tally export created',
  'export.downloaded': 'Tally export downloaded',
  'export.deleted': 'Tally export deleted',
  'export.verification_failed': 'Export failed its template check',
  'retention.document_deleted': 'Document deleted by retention policy',
  'retention.export_deleted': 'Export deleted by retention policy',
  'learning.rule_deactivated': 'Learned correction switched off',
  'backup.created': 'Backup taken',
  'license.activate': 'Licence activated',
  'license.imported': 'Licence file imported',
  'update.install_requested': 'Update installation started',
};

/** Filter choices: the server matches actions that start with the prefix. */
export const ACTION_GROUPS: { prefix: string; label: string }[] = [
  { prefix: '', label: 'Everything' },
  { prefix: 'auth.', label: 'Sign-ins and passwords' },
  { prefix: 'document.', label: 'Document decisions and edits' },
  { prefix: 'batch.', label: 'Uploads' },
  { prefix: 'export.', label: 'Tally exports' },
  { prefix: 'company.', label: 'Companies' },
  { prefix: 'user.', label: 'Users' },
  { prefix: 'retention.', label: 'Retention deletions' },
  { prefix: 'backup.', label: 'Backups' },
  { prefix: 'license.', label: 'Licence' },
  { prefix: 'update.', label: 'Updates' },
  { prefix: 'learning.', label: 'Learned corrections' },
];

/** Own entries only: a key like "constructor" must not find an Object.prototype member. */
function own(map: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

export function actionLabel(action: string): string {
  const known = own(ACTION_LABEL, action);
  if (known) return known;
  const s = action.replace(/[._]/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const KEY_LABEL: Record<string, string> = {
  fields: 'Changed',
  reason: 'Reason',
  accepted: 'Accepted',
  rejected: 'Rejected',
  approved: 'Approved',
  skipped: 'Skipped',
  exported: 'Exported',
  excluded: 'Left out',
  status: 'Status',
  name: 'Name',
  role: 'Role',
  category: 'Booked as',
  with_password: 'With password',
  file: 'File removed',
  cached_pages: 'Page images removed',
  lines_added: 'Lines added',
  lines_removed: 'Lines removed',
  lines_restored: 'Lines restored',
};

/** Ids and hashes are noise for a person; the raw entry stays available as a tooltip. */
const HIDDEN = new Set(['ids', 'sha256', 'company_id', 'document_id', 'batch_id', 'export_id', 'rule_id']);

const FIELD_LABEL: Record<string, string> = { gstins: 'GSTINs', pans: 'PANs', state_code: 'State code' };

function humanizeField(v: string): string {
  const known = own(FIELD_LABEL, v);
  if (known) return known;
  const line = /^items\.(\d+)\.(.+)$/.exec(v); // list position -> the line number the review screen shows
  if (line) return `Line ${Number(line[1]) + 1} ${own(ITEM_LABEL, line[2]!) ?? line[2]!.replace(/_/g, ' ')}`;
  const s = v.replace(/^(document|supplier|buyer|consignee|totals)\./, '$1 ').replace(/[._]/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function show(key: string, v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return key === 'file' ? (v ? 'yes' : 'no') : v ? 'yes' : 'no';
  if (Array.isArray(v)) return v.map((x) => (key === 'fields' && typeof x === 'string' ? humanizeField(x) : String(x))).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  if (key === 'file' && typeof v === 'number') return v ? 'yes' : 'no';
  return String(v).replace(/_/g, ' ');
}

/** "Changed: Ledger mapping · Reason: duplicate scan". Empty when there is nothing a person needs. */
export function describeDetails(details: Record<string, unknown> | null): string {
  if (!details) return '';
  return Object.entries(details)
    .filter(([k, v]) => !HIDDEN.has(k) && v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${own(KEY_LABEL, k) ?? k.replace(/_/g, ' ')}: ${show(k, v)}`)
    .join(' · ');
}
