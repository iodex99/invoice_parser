/** Dashboard figures (pure, unit-tested). */
import type { DocumentStatus } from '@invoice-parser/shared-types';

export interface Stage {
  key: string;
  label: string;
  statuses: DocumentStatus[];
  /** categorical colour slot, fixed per stage so a stage keeps its colour whatever the counts */
  slot: 1 | 2 | 3 | 4 | 5 | 6;
  n: number;
}

const STAGES: Omit<Stage, 'n'>[] = [
  { key: 'reading', label: 'Being read', statuses: ['queued', 'processing'], slot: 1 },
  { key: 'review', label: 'To review', statuses: ['needs_review', 'blocked'], slot: 2 },
  { key: 'auto', label: 'Auto-ready', statuses: ['auto_ready'], slot: 3 },
  { key: 'approved', label: 'Approved', statuses: ['approved'], slot: 4 },
  { key: 'exported', label: 'Exported', statuses: ['exported'], slot: 5 },
  {
    key: 'other',
    label: 'Set aside or unreadable',
    statuses: ['duplicate', 'rejected', 'excluded', 'failed', 'password_required', 'unsupported'],
    slot: 6,
  },
];

/** Every document falls in exactly one stage; the total is the sum of all statuses. */
export function stageSplit(by: Partial<Record<DocumentStatus, number>>): { total: number; stages: Stage[] } {
  const stages = STAGES.map((s) => ({ ...s, n: s.statuses.reduce((a, st) => a + (by[st] ?? 0), 0) }));
  return { total: stages.reduce((a, s) => a + s.n, 0), stages };
}
