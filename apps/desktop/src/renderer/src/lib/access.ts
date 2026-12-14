/**
 * Who works on which company, in words (pure, unit-tested).
 *
 * A Firm Admin sees every company; everyone else sees only the companies they are ticked for. The server enforces
 * it: these helpers only describe it.
 */

export interface Named {
  id: string;
  name: string;
}

/** "Priya", "Priya and Rahul", "Priya, Rahul and 2 more". */
export function namesSummary(names: string[], max = 2): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2 && max >= 2) return `${names[0]} and ${names[1]}`;
  if (names.length <= max) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/** The names of ``ids``, in the order of ``all`` (ids that are not in ``all`` are left out). */
function namesOf(ids: readonly string[], all: readonly Named[]): string[] {
  const want = new Set(ids);
  return all.filter((x) => want.has(x.id)).map((x) => x.name);
}

/** The companies a person sees, for the users list. ``null``: a Firm Admin, who sees every company. */
export function companiesSummary(ids: readonly string[] | null | undefined, companies: readonly Named[]): string {
  if (ids == null) return 'Every company';
  const names = namesOf(ids, companies);
  if (!names.length) return 'No companies yet';
  if (companies.length > 2 && names.length === companies.length) return `All ${companies.length} companies`;
  return namesSummary(names);
}

/** Who works on a company, besides the Firm Admins (who see every company). */
export function peopleSummary(ids: readonly string[] | null | undefined, people: readonly Named[]): string {
  const names = namesOf(ids ?? [], people);
  return names.length ? namesSummary(names) : 'Only Firm Admins';
}

/** Whether every word typed appears in ``label`` (any case, any order). */
export function matches(label: string, typed: string): boolean {
  const l = label.toLowerCase();
  return typed
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => l.includes(w));
}

/** The documents to try, nearest first, when moving from position ``idx`` of the queue in direction ``dir``. */
export function candidatesFrom(queue: readonly string[], idx: number, dir: 1 | -1): string[] {
  if (idx < 0) return [];
  return dir === 1 ? queue.slice(idx + 1) : queue.slice(0, idx).reverse();
}

export interface Skipped {
  id: string;
  locked_by_name: string | null;
}

/** "Skipped 1 invoice Asha has open." — after Next passed over invoices colleagues are reviewing. */
export function skippedNote(skipped: readonly Skipped[]): string | null {
  if (!skipped.length) return null;
  const names = [...new Set(skipped.map((s) => s.locked_by_name ?? 'a colleague'))];
  const n = skipped.length;
  const who = names.length === 1 ? `${names[0]} has` : `${namesSummary(names)} have`;
  return `Skipped ${n === 1 ? '1 invoice' : `${n} invoices`} ${who} open.`;
}
