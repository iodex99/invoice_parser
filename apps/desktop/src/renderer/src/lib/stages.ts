/**
 * The way an invoice goes, in the few words used everywhere (Home, the Invoices tabs, an upload's contents), and the
 * one thing to do next (pure, unit-tested).
 */
import type { DocumentStatus, Permission } from '@invoice-parser/shared-types';
import type { Route } from './routes';

export type StageKey = 'reading' | 'check' | 'ready' | 'approved' | 'exported' | 'problems' | 'aside';

export interface StageDef {
  key: StageKey;
  label: string;
  /** What it means, said once under the number. */
  caption: string;
  statuses: DocumentStatus[];
}

/** Every status is in exactly one stage. The first five are the way to Tally; the last two are off it. */
export const STAGES: readonly StageDef[] = [
  { key: 'reading', label: 'Being read', caption: 'no need to wait', statuses: ['queued', 'processing'] },
  { key: 'check', label: 'To check', caption: 'something needs a look', statuses: ['needs_review', 'blocked'] },
  { key: 'ready', label: 'Ready to approve', caption: 'read clearly, nothing flagged', statuses: ['auto_ready'] },
  { key: 'approved', label: 'Approved', caption: 'ready to export', statuses: ['approved'] },
  { key: 'exported', label: 'Exported', caption: 'in a Tally file', statuses: ['exported'] },
  {
    key: 'problems',
    label: 'Could not be read',
    caption: 'failed, locked or not an invoice file',
    statuses: ['failed', 'password_required', 'unsupported'],
  },
  { key: 'aside', label: 'Set aside', caption: 'not exported', statuses: ['rejected', 'duplicate', 'excluded'] },
];

export const stage = (key: StageKey): StageDef => STAGES.find((s) => s.key === key)!;

type Counts = Partial<Record<DocumentStatus, number>>;

export const countIn = (by: Counts, statuses: readonly DocumentStatus[]): number =>
  statuses.reduce((n, s) => n + (by[s] ?? 0), 0);

export type StageCount = StageDef & { n: number };

export const stageCounts = (by: Counts): StageCount[] => STAGES.map((s) => ({ ...s, n: countIn(by, s.statuses) }));

/** What an upload holds, e.g. ["2 to check", "14 exported"]; empty while there are no files. */
export function contents(by: Counts): { key: StageKey; text: string }[] {
  return stageCounts(by)
    .filter((s) => s.n > 0)
    .map((s) => ({ key: s.key, text: `${s.n} ${s.label.charAt(0).toLowerCase()}${s.label.slice(1)}` }));
}

export interface NextStep {
  key: 'check' | 'ready' | 'approved' | 'problems';
  n: number;
  title: string;
  detail: string;
  action: string;
  route: Route;
}

const invoices = (n: number): string => (n === 1 ? 'invoice' : 'invoices');

/** The one thing to do next, for what this person may do; null when nothing waits for them. */
export function nextStep(by: Counts, can: (p: Permission) => boolean): NextStep | null {
  const n = (k: StageKey): number => countIn(by, stage(k).statuses);
  const check = n('check');
  if (check && can('review'))
    return {
      key: 'check',
      n: check,
      title: `${invoices(check)} to check`,
      detail: 'Look at the marked values, correct what is wrong, approve.',
      action: 'Start checking',
      route: { name: 'queue', status: stage('check').statuses },
    };
  const ready = n('ready');
  if (ready && can('approve'))
    return {
      key: 'ready',
      n: ready,
      title: `${invoices(ready)} ready to approve`,
      detail: 'Read clearly and nothing was flagged. You can approve them together.',
      action: 'See and approve',
      route: { name: 'queue', status: stage('ready').statuses },
    };
  const approved = n('approved');
  if (approved && can('export'))
    return {
      key: 'approved',
      n: approved,
      title: `approved ${invoices(approved)} to export`,
      detail: 'Make the Excel file for TallyPrime.',
      action: 'Export to Tally',
      route: { name: 'exports' },
    };
  const problems = n('problems');
  if (problems)
    return {
      key: 'problems',
      n: problems,
      title: `${problems === 1 ? 'file' : 'files'} could not be read`,
      detail: 'Damaged, locked with a password, or not a PDF or picture.',
      action: 'See them',
      route: { name: 'queue', status: stage('problems').statuses },
    };
  return null;
}
