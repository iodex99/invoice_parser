/** "What the app knows" about a company, and a party's past in review, in plain words (pure, unit-tested). */
import type { CompanyMemory, MemoryHabit, MemorySupplier, PartyHistory } from '@invoice-parser/shared-types';
import { matches } from './access';
import { formatCount, formatDate, formatIndian } from './format';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const n = (count: number, one: string): string => `${formatCount(count)} ${one}${count === 1 ? '' : 's'}`;

/** "July and August 2026", "December 2026 and January 2027". The year is said once for months of one year. */
export function monthsText(months: readonly string[]): string {
  const said = months.map((m, i) => {
    const next = months[i + 1];
    const name = MONTHS[Number(m.slice(5, 7)) - 1] ?? m;
    return next?.slice(0, 4) === m.slice(0, 4) ? name : `${name} ${m.slice(0, 4)}`;
  });
  return said.length < 2 ? (said[0] ?? '') : `${said.slice(0, -1).join(', ')} and ${said.at(-1)}`;
}

/** Which part of the client's books the app has seen. */
export function coverageLine(m: CompanyMemory): string {
  const { date_from: from, date_to: to } = m.coverage;
  if (!from || !to) return 'No transactions were read yet, so nothing is known from past bills.';
  return `${n(m.bills.kept, 'bill')} in Tally, ${formatDate(from)} to ${formatDate(to)}.`;
}

/** What would make the app know more; most useful first. */
export function coverageAdvice(m: CompanyMemory): string[] {
  const out: string[] = [];
  const c = m.coverage;
  if (m.bills.without_ways > 0) {
    out.push(
      `${n(m.bills.without_ways, 'bill')} read by an older version only warn${m.bills.without_ways === 1 ? 's' : ''} about bills entered twice. Read the transactions once more and they count here too.`,
    );
  }
  if (c.missing_months.length) out.push(`Not read: ${monthsText(c.missing_months)}.`);
  if (c.due && c.date_to) out.push(`The last bill read is from ${formatDate(c.date_to)}. Read newer files from Tally.`);
  return out;
}

/** "14 of 16 bills", or that the bills do not agree or say nothing. */
export function evidence(h: Pick<MemoryHabit, 'bills' | 'of' | 'tally'>): string {
  if (!h.of) return 'No bills show it';
  if (h.tally === null) return `${n(h.of, 'bill')}, more than one way`;
  return h.bills === h.of ? (h.of === 1 ? '1 bill' : `All ${formatCount(h.of)} bills`) : `${formatCount(h.bills)} of ${n(h.of, 'bill')}`;
}

export const ledgerName = (ledger: string | null): string =>
  ledger === '*' || ledger === null ? 'Purchase ledger' : ledger || 'Several on one bill';

/** "Freight Inward 11, Repairs 1", or the one ledger they all went to. */
export function seenText(s: Pick<MemorySupplier, 'seen' | 'bills'>): string {
  if (!s.seen.length) return 'No bills read';
  if (s.seen.length === 1) return `${ledgerName(s.seen[0]!.ledger)}, ${s.bills === 1 ? '1 bill' : `all ${formatCount(s.bills)} bills`}`;
  return s.seen.map((x) => `${ledgerName(x.ledger)} ${formatCount(x.bills)}`).join(', ');
}

export function filterSuppliers(list: readonly MemorySupplier[], query: string): MemorySupplier[] {
  return list.filter((s) => matches([s.party, ledgerName(s.ledger), ...s.seen.map((x) => ledgerName(x.ledger))].join(' '), query));
}

/** Suppliers whose rule here is not where their bills in Tally go, first; they are the ones to look at. */
export function toLookAt(list: readonly MemorySupplier[]): MemorySupplier[] {
  return list.filter((s) => s.can_follow);
}

// ---------------------------------------------------------------- review
/** "12 bills in Tally from 03-04-2026 to 19-08-2026, ₹900 to ₹1,180, to Freight Inward (11 of 12) …" */
export function historyLine(h: PartyHistory, side: 'purchase' | 'sales' | null): string {
  const size =
    h.low && h.high ? (h.low === h.high ? `, ₹${formatIndian(h.low)}` : `, ₹${formatIndian(h.low)} to ₹${formatIndian(h.high)}`) : '';
  const total = h.ledgers.reduce((sum, x) => sum + x.bills, 0);
  const top = side === 'purchase' ? h.ledgers[0] : undefined;
  const where = !top
    ? ''
    : h.ledgers.length === 1
      ? `, to ${top.ledger === '*' ? 'the purchase ledger' : top.ledger}`
      : `, to ${h.ledgers.map((x) => `${x.ledger === '*' ? 'the purchase ledger' : x.ledger} (${x.bills} of ${total})`).join(', ')}`;
  const when = h.date_from === h.date_to ? `on ${h.date_from}` : `from ${h.date_from} to ${h.date_to}`;
  return `${n(h.bills, 'bill')} in Tally ${when}${size}${where}.`;
}

/** Names to offer for an item Tally does not have under the printed name: those that look alike, then what this party
 * sold or bought before. */
export function itemOffers(similar: readonly string[], history: PartyHistory | null | undefined, max = 4): string[] {
  return [...new Set([...similar, ...(history?.items ?? [])])].slice(0, Math.max(max, similar.length));
}
