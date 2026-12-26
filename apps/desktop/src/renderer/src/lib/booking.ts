/** Words for the review screen's "In Tally" panel (pure, unit-tested). */
import type { Booking } from '@invoice-parser/shared-types';

/** Whose books the bill's main ledger is in: only a purchase (or its debit note) goes to an expense ledger. */
export function bookingSide(b: Booking): 'purchase' | 'sales' | null {
  if (!b.category) return null;
  return b.category === 'purchase' || b.category === 'debit_note' ? 'purchase' : 'sales';
}

/** Why the bill goes to the ledger it does. */
export function expenseLine(b: Booking): string {
  const party = b.party?.ledger ?? 'this supplier';
  const name = (led: string | null): string => (led === '*' ? 'the purchase ledger' : (led ?? 'the purchase ledger'));
  if (b.ledger_from === 'bill' || b.bill_ledger) return `Only this bill goes to ${name(b.bill_ledger)}.`;
  if (b.ledger_from === 'supplier' || b.supplier_ledger) return `Bills from ${party} go to ${name(b.supplier_ledger)}.`;
  if (b.ledger_from === 'sac') return 'The expense ledger comes from the SAC code on the bill.';
  return 'Goes to the purchase ledger.';
}

/** Problems worth a line here: what the panel itself or the list of things to check already says is left out. */
export function shownProblems(b: Booking, said: readonly string[] = []): Booking['problems'] {
  return b.problems.filter((p) => p.code !== 'already_in_tally' && !said.includes(p.message));
}

/** What happens to names Tally does not have, if nothing is picked. */
export function newNames(b: Booking): string | null {
  const ledgers = new Set(b.entries.filter((e) => e.known === false).map((e) => e.ledger));
  const items = new Set(b.items.filter((i) => i.known === false).map((i) => i.stock_item));
  const n = ledgers.size + items.size;
  if (!n) return null;
  return `New in Tally? Leave ${n === 1 ? 'it' : 'them'} as ${n === 1 ? 'it is' : 'they are'}: the export comes with a masters file that creates what it can.`;
}
