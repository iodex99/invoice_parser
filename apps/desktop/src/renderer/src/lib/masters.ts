/**
 * The client's Tally masters as the app knows them: the names read from the Tally file, plus the ones added by hand
 * for ledgers (or items, units, voucher types, godowns) created in Tally after the file was read. Pure, unit-tested.
 *
 * Nothing here checks Tally itself: a name added by hand is what a person said exists there.
 */
import type { AddedMaster, LedgerGroup, MasterKind } from '@invoice-parser/shared-types';
import { gstinProblem } from './companySteps';

export type FileNames = Partial<Record<MasterKind, string[]>>;

export const MASTER_KINDS: { value: MasterKind; label: string; plural: string }[] = [
  { value: 'Ledger', label: 'Ledger', plural: 'ledgers' },
  { value: 'Stock item', label: 'Stock item', plural: 'stock items' },
  { value: 'Unit', label: 'Unit', plural: 'units' },
  { value: 'Voucher type', label: 'Voucher type', plural: 'voucher types' },
  { value: 'Godown', label: 'Godown', plural: 'godowns' },
];

/** What a ledger is for, in plain words, with the Tally group it is created under. */
export const LEDGER_GROUPS: { value: LedgerGroup; label: string; party?: boolean }[] = [
  { value: 'Sundry Creditors', label: 'Supplier (Sundry Creditors)', party: true },
  { value: 'Sundry Debtors', label: 'Customer (Sundry Debtors)', party: true },
  { value: 'Purchase Accounts', label: 'Purchase (Purchase Accounts)' },
  { value: 'Sales Accounts', label: 'Sales (Sales Accounts)' },
  { value: 'Indirect Expenses', label: 'Expense (Indirect Expenses)' },
  { value: 'Direct Expenses', label: 'Expense (Direct Expenses)' },
  { value: 'Indirect Incomes', label: 'Income (Indirect Incomes)' },
  { value: 'Duties & Taxes', label: 'Tax (Duties & Taxes)' },
  { value: 'Other', label: 'Another group' },
];

export const isParty = (g: LedgerGroup | null | undefined): boolean => LEDGER_GROUPS.some((x) => x.value === g && x.party);

/** Tally compares master names without case. */
export const nameKey = (name: string): string => name.trim().toLocaleLowerCase('en-IN');

export function kindLabel(kind: MasterKind, n?: number): string {
  const k = MASTER_KINDS.find((x) => x.value === kind);
  if (!k) return kind;
  return n === undefined ? k.label : `${n} ${n === 1 ? k.label.toLowerCase() : k.plural}`;
}

/** Where the app knows a name from: the Tally file, the hand-added list, or neither. */
export function whereKnown(kind: MasterKind, name: string, file: FileNames, added: readonly AddedMaster[]): 'file' | 'added' | null {
  const key = nameKey(name);
  if (!key) return null;
  if ((file[kind] ?? []).some((n) => nameKey(n) === key)) return 'file';
  if (added.some((m) => m.kind === kind && nameKey(m.name) === key)) return 'added';
  return null;
}

export type AddResult = { ok: true; list: AddedMaster[]; entry: AddedMaster } | { ok: false; error: string };

/** Add one master to the hand-added list, checked as the server checks it. */
export function addMaster(
  list: readonly AddedMaster[],
  input: { kind: MasterKind; name: string; under?: LedgerGroup | null; gstin?: string | null },
  file: FileNames,
): AddResult {
  const name = input.name.trim();
  if (!name) return { ok: false, error: 'Type the name exactly as it is in Tally.' };
  if ([...name].some((c) => c.charCodeAt(0) < 32)) return { ok: false, error: 'A Tally name cannot have tabs or line breaks.' };
  if (name.length > 256) return { ok: false, error: 'Tally names are at most 256 characters.' };
  const gstin = input.kind === 'Ledger' ? (input.gstin ?? '').toUpperCase().replace(/\s/g, '') : '';
  if (gstin) {
    const problem = gstinProblem(gstin);
    if (problem) return { ok: false, error: problem };
  }
  const where = whereKnown(input.kind, name, file, list);
  if (where === 'file') return { ok: false, error: `“${name}” is already in the client’s Tally file.` };
  if (where === 'added') return { ok: false, error: `“${name}” is already in the list.` };
  const entry: AddedMaster = {
    kind: input.kind,
    name,
    under: input.kind === 'Ledger' ? (input.under ?? null) : null,
    gstin: gstin || null,
  };
  return { ok: true, list: [...list, entry], entry };
}

/**
 * Change one hand-added entry (its name, kind, group or GSTIN), checked as a new one would be, except against
 * itself. It keeps its place in the list and when it was first added.
 */
export function replaceMaster(
  list: readonly AddedMaster[],
  old: AddedMaster,
  input: { kind: MasterKind; name: string; under?: LedgerGroup | null; gstin?: string | null },
  file: FileNames,
): AddResult {
  const at = list.indexOf(old);
  if (at < 0) return { ok: false, error: 'That entry is no longer in the list.' };
  const r = addMaster(
    list.filter((m) => m !== old),
    input,
    file,
  );
  if (!r.ok) return r;
  const entry: AddedMaster = old.added_at ? { ...r.entry, added_at: old.added_at } : r.entry;
  return { ok: true, list: list.map((m, i) => (i === at ? entry : m)), entry };
}

/** Hand-added entries a (newly read) Tally file now holds: the file takes over, so they leave the list on saving. */
export function nowInFile(added: readonly AddedMaster[], file: FileNames): AddedMaster[] {
  return added.filter((m) => whereKnown(m.kind, m.name, file, []) === 'file');
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether some known ledger has this name. A name with {rate} or {half} is a pattern ("Purchase @{rate}%"): it is
 * known when at least one ledger fits it for some rate.
 */
export function ledgerNameKnown(value: string, ledgers: readonly string[]): boolean {
  const v = value.trim();
  if (!v) return true;
  if (!/\{(rate|half)\}/.test(v)) return ledgers.some((n) => nameKey(n) === nameKey(v));
  const re = new RegExp(
    `^${escapeRe(v)
      .replace(/\\\{rate\\\}/g, '\\d+(?:\\.\\d+)?')
      .replace(/\\\{half\\\}/g, '\\d+(?:\\.\\d+)?')}$`,
    'i',
  );
  return ledgers.some((n) => re.test(n.trim()));
}

/** Every ledger name known: the file's and those added by hand. */
export function knownLedgers(file: FileNames, added: readonly AddedMaster[]): string[] {
  return [...(file.Ledger ?? []), ...added.filter((m) => m.kind === 'Ledger').map((m) => m.name)];
}

export interface FoundMaster {
  kind: MasterKind;
  name: string;
  from: 'file' | 'added';
}

/** Names containing every word typed, file and hand-added alike, A to Z; at most ``limit``. */
export function findMasters(q: string, file: FileNames, added: readonly AddedMaster[], limit = 50): { found: FoundMaster[]; more: number } {
  const words = q.toLocaleLowerCase('en-IN').split(/\s+/).filter(Boolean);
  if (!words.length) return { found: [], more: 0 };
  const all: FoundMaster[] = [
    ...MASTER_KINDS.flatMap((k) => (file[k.value] ?? []).map((name) => ({ kind: k.value, name, from: 'file' as const }))),
    ...added.map((m) => ({ kind: m.kind, name: m.name, from: 'added' as const })),
  ];
  const hits = all
    .filter((m) => {
      const n = m.name.toLocaleLowerCase('en-IN');
      return words.every((w) => n.includes(w));
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'en-IN'));
  return { found: hits.slice(0, limit), more: Math.max(0, hits.length - limit) };
}

type Obj = Record<string, unknown>;

function pairs(mapping: Obj): Record<string, string> {
  const v = mapping.party_ledger_by_gstin;
  return v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, string>) } : {};
}

/**
 * A party ledger added with its GSTIN: invoices with that GSTIN go to it (Party ledgers by GSTIN). Refused when the
 * GSTIN already goes to another ledger, so a link is never silently replaced.
 */
export function linkGstin(mapping: Obj, gstin: string, ledger: string): { ok: true; mapping: Obj } | { ok: false; error: string } {
  const by = pairs(mapping);
  const had = by[gstin];
  if (had && nameKey(had) !== nameKey(ledger)) {
    return {
      ok: false,
      error: `GSTIN ${gstin} already goes to the ledger “${had}” (Ledger names → Advanced: name lists). Change it there, or add this ledger without the GSTIN.`,
    };
  }
  return { ok: true, mapping: { ...mapping, party_ledger_by_gstin: { ...by, [gstin]: ledger } } };
}

/** Removing a party ledger added by hand also removes its GSTIN link, if the link still goes to it. */
export function unlinkGstin(mapping: Obj, gstin: string | null, ledger: string): Obj {
  if (!gstin) return mapping;
  const by = pairs(mapping);
  if (!by[gstin] || nameKey(by[gstin]!) !== nameKey(ledger)) return mapping;
  delete by[gstin];
  return { ...mapping, party_ledger_by_gstin: by };
}

/** "78 ledgers and 11 stock items from the Tally file; 2 added by hand". */
export function mastersSummary(counts: Record<string, number> | null | undefined, added: readonly AddedMaster[]): string {
  const parts: string[] = [];
  if (counts) {
    const l = counts.ledgers ?? 0;
    const i = counts.stock_items ?? 0;
    parts.push(`${l} ledger${l === 1 ? '' : 's'}${i ? ` and ${i} stock item${i === 1 ? '' : 's'}` : ''} from the Tally file`);
  }
  if (added.length) parts.push(`${added.length} added by hand`);
  return parts.join('; ');
}
