/** The company's Tally ledger mapping as a form: field metadata and helpers (pure, unit-tested). */

export interface LedgerField {
  key: string;
  label: string;
  /** May be left empty (sent as null): the in-state ledger is used then. */
  optional?: boolean;
  /** Uses {rate} / {half}: a preview for 18% GST is shown. */
  rated?: boolean;
  /** Shown when empty, instead of the standard hint. */
  placeholder?: string;
}

export interface LedgerSection {
  title: string;
  hint?: string;
  fields: LedgerField[];
}

export const LEDGER_SECTIONS: LedgerSection[] = [
  {
    title: 'Sales and purchase ledgers',
    hint: 'One ledger per GST rate. {rate} is replaced by the full rate (18), {half} by the CGST/SGST rate (9).',
    fields: [
      { key: 'sales_ledger', label: 'Sales (in-state)', rated: true },
      { key: 'sales_ledger_interstate', label: 'Sales (inter-state)', rated: true, optional: true },
      { key: 'sales_ledger_exempt', label: 'Sales (exempt / nil)' },
      { key: 'sales_ledger_export', label: 'Sales (export, zero-rated)', optional: true, placeholder: 'Exempt ledger' },
      { key: 'purchase_ledger', label: 'Purchase (in-state)', rated: true },
      { key: 'purchase_ledger_interstate', label: 'Purchase (inter-state)', rated: true, optional: true },
      { key: 'purchase_ledger_exempt', label: 'Purchase (exempt / nil)' },
    ],
  },
  {
    title: 'GST ledgers on sales (output)',
    fields: [
      { key: 'output_cgst', label: 'CGST', rated: true },
      { key: 'output_sgst', label: 'SGST', rated: true },
      { key: 'output_utgst', label: 'UTGST', rated: true },
      { key: 'output_igst', label: 'IGST', rated: true },
      { key: 'output_cess', label: 'Cess' },
    ],
  },
  {
    title: 'GST ledgers on purchases (input)',
    fields: [
      { key: 'input_cgst', label: 'CGST', rated: true },
      { key: 'input_sgst', label: 'SGST', rated: true },
      { key: 'input_utgst', label: 'UTGST', rated: true },
      { key: 'input_igst', label: 'IGST', rated: true },
      { key: 'input_cess', label: 'Cess' },
    ],
  },
  {
    title: 'Other ledgers',
    fields: [
      { key: 'freight_ledger', label: 'Freight' },
      { key: 'packing_ledger', label: 'Packing' },
      { key: 'other_charges_ledger', label: 'Other charges' },
      { key: 'round_off_ledger', label: 'Round off' },
      { key: 'godown', label: 'Godown for stock lines', placeholder: 'Main Location' },
    ],
  },
];

export const VOUCHER_TYPES: { key: string; label: string }[] = [
  { key: 'sales', label: 'Sales' },
  { key: 'purchase', label: 'Purchase' },
  { key: 'credit_note', label: 'Credit note' },
  { key: 'debit_note', label: 'Debit note' },
];

export interface PairList {
  key: string;
  label: string;
  hint: string;
  example: string;
  upperKeys?: boolean;
}

export const PAIR_LISTS: PairList[] = [
  {
    key: 'party_ledger_by_gstin',
    label: 'Party ledgers by GSTIN',
    hint: 'When the party ledger in Tally is not named exactly as on the invoice.',
    example: '27AAKFS4821M1Z5 = Sharma Traders (Pune)',
    upperKeys: true,
  },
  {
    key: 'party_ledger_by_name',
    label: 'Party ledgers by name',
    hint: 'For parties without a GSTIN.',
    example: 'Ramesh Kumar = Ramesh Kumar (Cash)',
  },
  {
    key: 'overrides',
    label: 'Ledger for one rate',
    hint: 'Overrides a name pattern above for one GST rate. Keys: sales:18, purchase:5, output_igst:12, input_cgst:18 — always the full rate. When an inter-state ledger is set, inter-state invoices use sales_interstate:18 and purchase_interstate:18 instead.',
    example: 'sales:18 = Local Sales 18%',
  },
  {
    key: 'purchase_ledger_by_party',
    label: 'Expense ledger by supplier',
    hint: 'Every bill of this supplier (its ledger name in Tally) goes to this ledger. Use * for the purchase ledger.',
    example: 'Swift Logistics = Freight Inward',
  },
  {
    key: 'godown_by_party',
    label: 'Godown by supplier',
    hint: 'Goods from this supplier go to this godown instead of the usual one.',
    example: 'Sharma Traders = Bhiwandi Warehouse',
  },
  {
    key: 'purchase_ledger_by_sac',
    label: 'Expense ledgers by SAC',
    hint: 'A purchase line with this SAC goes to this ledger instead of the purchase ledger (filled from the Tally masters).',
    example: '998221 = Professional & Legal Fees',
  },
  {
    key: 'tds_nature_by_ledger',
    label: 'TDS nature of payment by expense ledger',
    hint: 'Expense ledger = nature of payment. The rate, limit and TDS ledger of each nature come from the Tally masters (JSON view).',
    example: 'Professional & Legal Fees = Fees for Professional Services',
  },
  {
    key: 'foreign_currency_ledgers',
    label: 'Party ledgers in a foreign currency',
    hint: 'Invoices of these parties are not exported: the template has no currency columns. Enter them in Tally.',
    example: 'Overseas Sample Buyer LLC - Dubai = $',
  },
  {
    key: 'stock_item_by_description',
    label: 'Stock items (inventory mode)',
    hint: 'Invoice description = stock item name in Tally.',
    example: 'MS Bracket 40mm = Brackets - MS 40',
  },
  {
    key: 'unit_aliases',
    label: 'Units',
    hint: 'Unit on the invoice = unit name in Tally.',
    example: 'NOS = Nos',
    upperKeys: true,
  },
];

/** How many entries a setting that is a name map holds (0 when unset). */
export function countOf(v: unknown): number {
  return v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).length : 0;
}

/** The ledger name a template produces for a GST rate (preview only; the server does the real thing). */
export function previewName(template: string, rate: number): string {
  const half = rate / 2;
  return template.replaceAll('{rate}', String(rate)).replaceAll('{half}', Number.isInteger(half) ? String(half) : half.toFixed(1));
}

/** `key = value` lines for a string map. */
export function formatPairs(v: unknown): string {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return '';
  return Object.entries(v as Record<string, unknown>)
    .map(([k, x]) => `${k} = ${String(x)}`)
    .join('\n');
}

/** Parse `key = value` lines (blank lines ignored). Reports the first problem with its line number. */
export function parsePairs(
  text: string,
  upperKeys = false,
): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const out: Record<string, string> = {};
  const rows = text.split(/\r?\n/);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!.trim();
    if (!row) continue;
    const at = row.indexOf('=');
    if (at < 0) return { ok: false, error: `Line ${i + 1}: write it as  name on invoice = name in Tally.` };
    let k = row.slice(0, at).trim();
    const v = row.slice(at + 1).trim();
    if (!k || !v) return { ok: false, error: `Line ${i + 1}: both sides of “=” are needed.` };
    if (upperKeys) k = k.toUpperCase();
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') return { ok: false, error: `Line ${i + 1}: not allowed.` };
    if (Object.hasOwn(out, k)) return { ok: false, error: `Line ${i + 1}: “${k}” is listed twice.` };
    out[k] = v;
  }
  return { ok: true, value: out };
}
