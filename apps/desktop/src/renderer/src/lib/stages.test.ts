import type { DocumentStatus, Permission } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { DOC_STATUS_LABEL } from './fields';
import { contents, nextStep, stageCounts, STAGES } from './stages';

const everyone = (): boolean => true;
const only =
  (...p: Permission[]) =>
  (x: Permission): boolean =>
    p.includes(x);

describe('stages', () => {
  it('put every status in exactly one stage', () => {
    const seen = STAGES.flatMap((s) => s.statuses);
    expect([...seen].sort()).toEqual((Object.keys(DOC_STATUS_LABEL) as DocumentStatus[]).sort());
  });

  it('add up, so no invoice is missing from Home', () => {
    const by = { needs_review: 3, blocked: 2, exported: 4, duplicate: 1, failed: 1 };
    expect(stageCounts(by).reduce((n, s) => n + s.n, 0)).toBe(11);
    expect(stageCounts(by).find((s) => s.key === 'check')?.n).toBe(5);
  });

  it('say in words what an upload holds, leaving out what it does not', () => {
    expect(contents({ blocked: 1, needs_review: 1, exported: 14 }).map((c) => c.text)).toEqual(['2 to check', '14 exported']);
    expect(contents({})).toEqual([]);
  });
});

describe('the next step', () => {
  it('is the earliest thing waiting: check, then approve, then export, then problems', () => {
    const all = { needs_review: 1, auto_ready: 2, approved: 3, failed: 4 };
    expect(nextStep(all, everyone)).toMatchObject({ key: 'check', n: 1, title: 'invoice to check' });
    expect(nextStep({ ...all, needs_review: 0 }, everyone)).toMatchObject({ key: 'ready', n: 2 });
    expect(nextStep({ approved: 3, failed: 4 }, everyone)).toMatchObject({ key: 'approved', route: { name: 'exports' } });
    expect(nextStep({ failed: 1 }, everyone)).toMatchObject({ key: 'problems', title: 'file could not be read' });
  });

  it('is nothing when all is done, or while files are still being read', () => {
    expect(nextStep({ exported: 9, processing: 2 }, everyone)).toBeNull();
  });

  it('offers only what the person may do', () => {
    expect(nextStep({ needs_review: 1, approved: 2 }, only('export'))?.key).toBe('approved');
    expect(nextStep({ needs_review: 1 }, only('upload'))).toBeNull();
  });
});
