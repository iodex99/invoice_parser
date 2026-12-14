import type { Permission } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { findGuides, GUIDES } from './guides';

const everyone = (): boolean => true;
const staff = (p: Permission): boolean => !['manage_users', 'manage_settings', 'view_audit', 'backup'].includes(p);

describe('how-to guides', () => {
  it('have unique ids and real steps', () => {
    expect(new Set(GUIDES.map((g) => g.id)).size).toBe(GUIDES.length);
    for (const g of GUIDES) expect(g.steps.length).toBeGreaterThan(1);
  });

  it('stay short', () => {
    for (const g of GUIDES) {
      expect(g.steps.length).toBeLessThanOrEqual(4);
      for (const step of g.steps) expect(step.length).toBeLessThanOrEqual(130);
      expect((g.tip ?? '').length).toBeLessThanOrEqual(90);
    }
  });

  it('show only what the person may do', () => {
    const ids = findGuides('', staff).map((g) => g.id);
    expect(ids).toContain('upload');
    expect(ids).toContain('two-step');
    expect(ids).not.toContain('add-user');
    expect(ids).not.toContain('backup');
    expect(findGuides('', everyone).map((g) => g.id)).toContain('add-user');
  });

  it('are found by any words, in any order', () => {
    expect(findGuides('tally masters', everyone)[0]?.id).toBe('company-from-tally');
    expect(findGuides('INVENTORY json', everyone).map((g) => g.id)).toEqual(['company-from-tally']);
    expect(findGuides('qr phone', everyone).map((g) => g.id)).toContain('phone');
    expect(findGuides('nothing like this', everyone)).toEqual([]);
  });

  it('never claim the Tally import is checked', () => {
    const text = GUIDES.flatMap((g) => [g.summary, g.tip ?? '', ...g.steps]).join(' ').toLowerCase();
    expect(text).toContain('not verified automatically');
    expect(text).not.toMatch(/import (is|was) verified/);
  });
});
