/** Wording and small decisions of the capture page, kept apart from the DOM so they can be tested. */
import type { Problem } from './client';

export function pageLabel(i: number): string {
  return `Page ${i + 1}`;
}

export function takeLabel(pagesSoFar: number): string {
  return pagesSoFar === 0 ? 'Take photo of page 1' : `Add page ${pagesSoFar + 1}`;
}

export function sendLabel(pages: number): string {
  if (pages === 0) return 'Send invoice';
  return pages === 1 ? 'Send invoice (1 page)' : `Send invoice (${pages} pages)`;
}

export function timeLeft(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  return `Ends in ${m}:${String(s % 60).padStart(2, '0')}`;
}

export interface PageSummary {
  tone: 'ok' | 'warn' | 'bad' | 'busy';
  label: string;
}

export function summarise(p: { busy: boolean; error: string | null; serverId: string | null; problems: Problem[] }): PageSummary {
  if (p.busy) return { tone: 'busy', label: 'Checking…' };
  if (p.error || p.serverId === null) return { tone: 'bad', label: 'Not sent' };
  if (p.problems.some((x) => x.severity === 'retake')) return { tone: 'bad', label: 'Retake advised' };
  if (p.problems.length) return { tone: 'warn', label: 'Usable' };
  return { tone: 'ok', label: 'Good' };
}

/** Several photos chosen at once: how many fit as pages of the invoice being put together. */
export function fitPages(chosen: number, have: number, maxPages: number): { take: number; dropped: number } {
  const take = Math.max(0, Math.min(chosen, maxPages - have));
  return { take, dropped: chosen - take };
}

export function choiceText(photos: number): string {
  return `You chose ${photos} photos. Are they the pages of one invoice, or ${photos} separate invoices?`;
}

export function bulkProgress(current: number, total: number): string {
  return `Sending invoice ${current} of ${total}…`;
}

export interface BulkResult {
  sent: number;
  failed: number;
  notTried: number; // the code ended or took no more invoices before these were reached
  hardToRead: number; // sent, but the check advised a retake
}

const invoices = (n: number): string => `${n} invoice${n === 1 ? '' : 's'}`;

export function bulkSummary(r: BulkResult): string {
  const parts = [r.sent ? `${invoices(r.sent)} sent.` : 'No invoice was sent.'];
  if (r.hardToRead)
    parts.push(
      r.hardToRead === 1
        ? '1 photo looks hard to read; check it on the computer.'
        : `${r.hardToRead} photos look hard to read; check them on the computer.`,
    );
  if (r.failed) parts.push(`${r.failed} could not be sent; choose ${r.failed === 1 ? 'it' : 'them'} again.`);
  if (r.notTried) parts.push(`${r.notTried} not sent: this code takes no more. Make a new one for the rest.`);
  return parts.join(' ');
}
