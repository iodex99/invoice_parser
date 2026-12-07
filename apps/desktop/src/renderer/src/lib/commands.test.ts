import { describe, expect, it } from 'vitest';
import { matchScore, rankItems, resultsFor } from './commands';

const items = [
  { label: 'Dashboard' },
  { label: 'Batches & upload', keywords: 'files drop pdf' },
  { label: 'Document queue', keywords: 'review' },
  { label: 'Backups' },
  { label: 'Tally exports' },
];

describe('command matching', () => {
  it('prefers the start of the label, then a word start, then anywhere', () => {
    expect(matchScore('dash', items[0]!)).toBeGreaterThan(matchScore('queue', items[2]!));
    expect(matchScore('queue', items[2]!)).toBe(80);
    expect(matchScore('ash', items[0]!)).toBe(60);
  });

  it('uses keywords and letters in order as a last resort', () => {
    expect(matchScore('pdf', items[1]!)).toBe(50);
    expect(matchScore('bkp', items[3]!)).toBe(20);
    expect(matchScore('zzz', items[3]!)).toBe(-1);
    expect(matchScore('shr', items[0]!)).toBe(-1);
    expect(matchScore('tex', items[4]!)).toBe(20);
  });

  it('ranks best first and keeps everything for an empty query', () => {
    expect(rankItems('', items)).toEqual(items);
    expect(rankItems('ex', items).map((i) => i.label)).toEqual(['Tally exports']);
    expect(rankItems('b', items).map((i) => i.label)).toEqual(['Backups', 'Batches & upload', 'Dashboard']);
  });
});

describe('document results belong to the query they answer', () => {
  it('shows results only for the query that is typed now', () => {
    const answer = { q: 'inv-12', items: ['a', 'b'] };
    expect(resultsFor(answer, 'inv-12')).toEqual(['a', 'b']);
    expect(resultsFor(answer, '  inv-12 ')).toEqual(['a', 'b']);
    // typed on while the older search was still showing: its rows must not be opened with Enter
    expect(resultsFor(answer, 'inv-123')).toEqual([]);
    expect(resultsFor(null, 'inv-12')).toEqual([]);
  });
});
