import type { DocumentStatus, FilePart } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import { canArrangePages, neighbours, pagesLabel, queueAfter } from './pages';

const part = (id: string, from: number, to = from, status: DocumentStatus = 'needs_review'): FilePart => ({
  id,
  pages: [from, to],
  status,
  invoice_number: `INV-${id}`,
  supplier: null,
  version: 1,
});

describe('pagesLabel', () => {
  it('numbers pages from 1', () => {
    expect(pagesLabel([0, 0])).toBe('page 1');
    expect(pagesLabel([2, 3])).toBe('pages 3 and 4');
    expect(pagesLabel([2, 5])).toBe('pages 3 to 6');
  });
});

describe('neighbours', () => {
  it('finds the invoices just before and after', () => {
    const n = neighbours([part('a', 0, 1), part('b', 2), part('c', 3)], 'b');
    expect([n.before?.part.id, n.before?.where, n.after?.part.id]).toEqual(['a', 'pages 1 and 2', 'c']);
    expect(n.before?.what).toBe('INV-a');
    expect(n.before?.problem).toBeNull();
  });

  it('has none at the ends, for an unknown invoice, or across deleted pages', () => {
    expect(neighbours([part('a', 0)], 'a')).toEqual({ before: null, after: null });
    expect(neighbours([part('a', 0)], 'x')).toEqual({ before: null, after: null });
    expect(neighbours([part('a', 0), part('c', 2)], 'a').after).toBeNull();
  });

  it('says why a decided or unread one cannot be joined', () => {
    const n = neighbours([part('a', 0, 0, 'approved'), part('b', 1), part('c', 2, 2, 'queued')], 'b');
    expect(n.before?.problem).toContain('approved');
    expect(n.after?.problem).toContain('still being read');
  });
});

describe('canArrangePages', () => {
  it('is for several pages or a file of several invoices', () => {
    expect(canArrangePages(1, [part('a', 0)], 'a')).toBe(false);
    expect(canArrangePages(2, [part('a', 0, 1)], 'a')).toBe(true);
    expect(canArrangePages(1, [part('a', 0), part('b', 1)], 'a')).toBe(true);
  });
});

describe('queueAfter', () => {
  it('puts the new invoice right after the one that was split', () => {
    expect(queueAfter(['x', 'a', 'y'], 'a', { added: 'n' })).toEqual(['x', 'a', 'n', 'y']);
    expect(queueAfter([], 'a', { added: 'n' })).toEqual(['a', 'n']);
  });
  it('drops the joined one', () => {
    expect(queueAfter(['x', 'a', 'y'], 'a', { removed: 'y' })).toEqual(['x', 'a']);
  });
});
