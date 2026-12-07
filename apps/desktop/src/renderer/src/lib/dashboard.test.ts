import type { DocumentStatus } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { stageSplit } from './dashboard';

const ALL: DocumentStatus[] = [
  'queued',
  'processing',
  'needs_review',
  'auto_ready',
  'blocked',
  'approved',
  'rejected',
  'duplicate',
  'excluded',
  'exported',
  'failed',
  'password_required',
  'unsupported',
];

describe('stageSplit', () => {
  it('puts every status in exactly one stage', () => {
    const { stages } = stageSplit({});
    const seen = stages.flatMap((s) => s.statuses).sort();
    expect(seen).toEqual([...ALL].sort());
  });

  it('adds up per stage and in total, with fixed colour slots', () => {
    const { total, stages } = stageSplit({ needs_review: 3, blocked: 2, exported: 4, duplicate: 1, failed: 1 });
    expect(total).toBe(11);
    expect(stages.map((s) => [s.key, s.n, s.slot])).toEqual([
      ['reading', 0, 1],
      ['review', 5, 2],
      ['auto', 0, 3],
      ['approved', 0, 4],
      ['exported', 4, 5],
      ['other', 2, 6],
    ]);
  });
});
