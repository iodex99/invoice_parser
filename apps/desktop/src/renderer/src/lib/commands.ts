/** Matching for the command palette (pure, unit-tested). */

export interface Matchable {
  label: string;
  keywords?: string;
}

/**
 * How well `query` matches: label start beats a word start, which beats anywhere in the label, which beats the
 * keywords, which beats letters in order ("bkp" -> "Backups"). -1 when it does not match at all.
 */
export function matchScore(query: string, item: Matchable): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const label = item.label.toLowerCase();
  if (label.startsWith(q)) return 100 - Math.min(label.length - q.length, 40) / 100;
  if (label.split(/[\s/&·-]+/).some((w) => w.startsWith(q))) return 80;
  if (label.includes(q)) return 60;
  const kw = (item.keywords ?? '').toLowerCase();
  if (kw.split(/\s+/).some((w) => w.startsWith(q))) return 50;
  if (kw.includes(q)) return 40;
  return lettersInOrder(q, label) ? 20 : -1;
}

/** The query's letters appear in order, starting at the start of a word ("bkp" in "Backups", not "shr" in "dashboard"). */
function lettersInOrder(q: string, label: string): boolean {
  for (let start = 0; start < label.length; start++) {
    const wordStart = start === 0 || /[\s/&·-]/.test(label[start - 1]!);
    if (!wordStart || label[start] !== q[0]) continue;
    let i = 0;
    for (let k = start; k < label.length && i < q.length; k++) if (label[k] === q[i]) i++;
    if (i === q.length) return true;
  }
  return false;
}

/** A search answer, kept with the query it answers. */
export interface SearchAnswer<T> {
  q: string;
  items: T[];
}

/** The answer's items if it answers what is typed now; an older answer still on screen must not be opened. */
export function resultsFor<T>(answer: SearchAnswer<T> | null, query: string): T[] {
  return answer && answer.q === query.trim() ? answer.items : [];
}

/** Items that match, best first; ties keep their original order. With no query, everything in order. */
export function rankItems<T extends Matchable>(query: string, items: T[]): T[] {
  if (!query.trim()) return items;
  return items
    .map((item, i) => ({ item, i, s: matchScore(query, item) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.item);
}
