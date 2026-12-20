import type { DocumentStatus, FilePart } from '@invoice-parser/shared-types';

/** Statuses the server lets a reviewer split or join (the pages are read again, so nothing decided). */
const OPEN = new Set<DocumentStatus>(['needs_review', 'auto_ready', 'blocked']);

export interface Neighbour {
  part: FilePart;
  /** "page 3" or "pages 3 and 4", numbered as in the file */
  where: string;
  /** what was read from it, or null */
  what: string | null;
  /** why it cannot be joined now, or null */
  problem: string | null;
}

export function pagesLabel([from, to]: [number | null, number | null]): string {
  const a = (from ?? 0) + 1;
  const b = (to ?? from ?? 0) + 1;
  if (a === b) return `page ${a}`;
  return b === a + 1 ? `pages ${a} and ${b}` : `pages ${a} to ${b}`;
}

function neighbour(part: FilePart | undefined, touches: boolean): Neighbour | null {
  if (!part || !touches) return null;
  return {
    part,
    where: pagesLabel(part.pages),
    what: [part.invoice_number, part.supplier].filter(Boolean).join(', ') || null,
    problem: OPEN.has(part.status)
      ? null
      : part.status === 'queued' || part.status === 'processing'
        ? 'It is still being read. Try again in a moment.'
        : `It is ${part.status.replace(/_/g, ' ')}. Open it and reopen it first.`,
  };
}

/** The invoices directly before and after this one in the same file (none where pages between them were deleted). */
export function neighbours(parts: FilePart[], docId: string): { before: Neighbour | null; after: Neighbour | null } {
  const i = parts.findIndex((p) => p.id === docId);
  if (i < 0) return { before: null, after: null };
  const me = parts[i]!;
  const before = parts[i - 1];
  const after = parts[i + 1];
  return {
    before: neighbour(before, !!before && me.pages[0] !== null && before.pages[1] === me.pages[0] - 1),
    after: neighbour(after, !!after && me.pages[1] !== null && after.pages[0] === me.pages[1] + 1),
  };
}

/** Is there anything to split or join? One page that is a whole file has neither. */
export function canArrangePages(pageCount: number, parts: FilePart[], docId: string): boolean {
  const n = neighbours(parts, docId);
  return pageCount > 1 || !!n.before || !!n.after;
}

/** The review list after a split (the new invoice comes right after this one) or a join (the other one is gone). */
export function queueAfter(queue: string[], docId: string, change: { added?: string; removed?: string }): string[] {
  const out = queue.filter((id) => id !== change.removed);
  if (!change.added) return out;
  const i = out.indexOf(docId);
  if (i < 0) return [...out, docId, change.added];
  return [...out.slice(0, i + 1), change.added, ...out.slice(i + 1)];
}
