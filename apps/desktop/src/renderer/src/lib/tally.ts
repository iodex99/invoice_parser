import type { TallyMastersSource } from '@invoice-parser/shared-types';
import { formatCount } from './format';

/** One file of a masters reading, and what it added: "Statutory Masters: 104 masters, none used for invoices". */
export function sourceLine(src: TallyMastersSource): string {
  const other = Math.max(0, src.masters - src.used - src.repeated);
  const parts = [
    src.used ? `${formatCount(src.used)} used` : 'none used for invoices',
    ...(src.repeated ? [`${formatCount(src.repeated)} already in an earlier file`] : []),
    ...(other && src.used ? [`${formatCount(other)} not needed for invoices`] : []),
  ];
  return `${src.label}: ${formatCount(src.masters)} masters, ${parts.join(', ')}`;
}

/** Ledger settings keyed by name (parties, units, voucher types, per-rate overrides): combined, not replaced. */
const MAP_FIELDS = new Set([
  'overrides',
  'party_ledger_by_gstin',
  'party_ledger_by_name',
  'unit_aliases',
  'voucher_type_names',
  'stock_item_by_description',
  'purchase_ledger_by_sac',
  'tds_natures',
  'tds_nature_by_ledger',
  'tds_parties',
  'foreign_currency_ledgers',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Merge ledger settings read from a TallyPrime masters export into the company's current ones. A ledger name the
 * file decided replaces the current one; lists of names are combined, the file's entry winning for the same key.
 * Settings the file did not decide are kept as they are.
 */
export function mergeMapping(current: Record<string, unknown>, add: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(add)) {
    const cur = current[k];
    out[k] = MAP_FIELDS.has(k) && isRecord(cur) && isRecord(v) ? { ...cur, ...v } : v;
  }
  return out;
}
