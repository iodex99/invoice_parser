import type { Permission } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  boldRuns,
  DEFAULT_GLOSS_FILTER,
  GLOSS_TOPICS,
  GLOSSARY,
  glossGroups,
  isGlossFiltered,
  topicCounts,
  type GlossFilter,
} from './glossary';
import { DEFAULT_GUIDE_FILTER, filterGuides, GUIDES, guideScreens, isGuideFiltered, findGuides } from './guides';

const f = (part: Partial<GlossFilter>): GlossFilter => ({ ...DEFAULT_GLOSS_FILTER, ...part });
const labels = (part: Partial<GlossFilter>): string[] => glossGroups(GLOSSARY, f(part)).flatMap((g) => g.entries.map((e) => e.label));

describe('glossary', () => {
  it('shows every topic, in the guide order, when nothing is chosen', () => {
    const groups = glossGroups(GLOSSARY, DEFAULT_GLOSS_FILTER);
    expect(groups.map((g) => g.topic.id)).toEqual(GLOSS_TOPICS.map((t) => t.id));
    expect(groups.reduce((n, g) => n + g.entries.length, 0)).toBe(GLOSSARY.length);
    expect(isGlossFiltered(DEFAULT_GLOSS_FILTER)).toBe(false);
  });

  it('finds entries by their label, text, code or topic, and counts each topic within the search', () => {
    expect(labels({ q: 'blocked' })).toEqual(['Must be fixed']);
    expect(labels({ q: 'password_required' })).toEqual(['Needs its password']);
    expect(labels({ q: 'learned' })).toEqual(expect.arrayContaining(['Learned', 'Learned rule']));
    // the topic's own words find all of it
    expect(labels({ q: 'keyboard' })).toHaveLength(8);
    const counts = topicCounts(GLOSSARY, 'GSTIN');
    expect(counts.all).toBe(Object.entries(counts).filter(([k]) => k !== 'all').reduce((n, [, v]) => n + v, 0));
    expect(counts.doc).toBe(1);
    expect(counts.keys).toBe(0);
    expect(labels({ q: 'nothing like this at all' })).toEqual([]);
  });

  it('filters by topic and leaves out topics with nothing found', () => {
    expect(glossGroups(GLOSSARY, f({ topic: 'roles' })).map((g) => g.topic.id)).toEqual(['roles']);
    expect(glossGroups(GLOSSARY, f({ topic: 'keys', q: 'gstin' }))).toEqual([]);
    expect(isGlossFiltered(f({ topic: 'roles' }))).toBe(true);
    expect(isGlossFiltered(f({ q: '  ' }))).toBe(false);
  });

  it('sorts A to Z within each topic, but keeps steps in order', () => {
    expect(labels({ topic: 'terms', sort: 'az' })).toEqual([
      'Evidence',
      'Learned rule',
      'Masters',
      'Masters file',
      'Place of supply',
      'Read-only mode',
      'Tally files',
      'Upload',
      'Voucher type',
    ]);
    expect(labels({ topic: 'doc', sort: 'az' })[0]).toBe('Approved');
    expect(labels({ topic: 'flow', sort: 'az' })).toEqual(labels({ topic: 'flow' }));
    expect(labels({ topic: 'flow' })[0]).toBe('Upload');
    expect(labels({ topic: 'flow' }).at(-1)).toBe('Import into Tally');
  });

  it('never claims the Tally import is checked', () => {
    const text = GLOSSARY.map((e) => e.text).join(' ').toLowerCase();
    expect(text).toContain('not verified automatically');
    expect(text).not.toMatch(/import (is|was) verified/);
  });

  it('marks bold text', () => {
    expect(boldRuns('Tap **Send invoice** now')).toEqual([
      ['Tap ', false],
      ['Send invoice', true],
      [' now', false],
    ]);
    expect(boldRuns('plain')).toEqual([['plain', false]]);
  });
});

describe('how-to guide filters', () => {
  const everyone = (): boolean => true;
  const staff = (p: Permission): boolean => !['manage_users', 'manage_settings', 'view_audit', 'backup'].includes(p);

  it('filter by the screen a guide starts on, counted within the search and what the person may do', () => {
    const screens = Object.fromEntries(guideScreens(findGuides('', everyone)));
    expect(screens.backups).toBe(1);
    expect(Object.fromEntries(guideScreens(findGuides('', staff))).backups).toBeUndefined();
    const ids = filterGuides({ ...DEFAULT_GUIDE_FILTER, screen: 'exports' }, everyone).map((g) => g.id);
    expect(ids.length).toBe(screens.exports);
    for (const id of ids) expect(GUIDES.find((g) => g.id === id)?.go?.screen).toBe('exports');
    expect(isGuideFiltered({ ...DEFAULT_GUIDE_FILTER, screen: 'exports' })).toBe(true);
    expect(isGuideFiltered(DEFAULT_GUIDE_FILTER)).toBe(false);
  });

  it('sort A to Z or keep the usual order', () => {
    const usual = filterGuides(DEFAULT_GUIDE_FILTER, everyone).map((g) => g.title);
    expect(usual).toEqual(GUIDES.map((g) => g.title));
    const az = filterGuides({ ...DEFAULT_GUIDE_FILTER, sort: 'az' }, everyone).map((g) => g.title);
    expect(az).toEqual([...usual].sort((a, b) => a.localeCompare(b, 'en-IN', { sensitivity: 'base' })));
  });
});
