/**
 * Field paths ("document.invoice_number", "items.0.quantity"), effective values, edit conversions and issue
 * mapping for the review screen. Paths are exactly what PATCH /api/documents/{id} accepts in `changes`.
 */
import type {
  BBox,
  DocumentStatus,
  ExtractedInvoice,
  Field,
  FieldStatus,
  Issue,
  Method,
  Severity,
} from '@invoice-parser/shared-types';
import { formatDate, formatIndian, parseIndianNumber, parseUserDate } from './format';

export type FieldKind = 'text' | 'amount' | 'rate' | 'number' | 'date' | 'bool' | 'doctype' | 'lines' | 'gstin';

const DATE_LEAVES = new Set(['invoice_date', 'due_date', 'po_date', 'ack_date', 'original_invoice_date']);
const AMOUNT_LEAVES = new Set([
  'rate',
  'gross_amount',
  'discount',
  'taxable_value',
  'cgst',
  'sgst',
  'utgst',
  'igst',
  'cess',
  'line_total',
  'subtotal',
  'total_discount',
  'taxable_amount',
  'freight',
  'packing',
  'other_charges',
  'tds',
  'tcs',
  'round_off',
  'grand_total',
  'advance_received',
  'amount_paid',
  'outstanding',
  'amount_in_words_value',
]);
const NUMBER_LEAVES = new Set(['quantity', 'exchange_rate']);

export const DOCUMENT_TYPES = [
  'tax_invoice',
  'invoice',
  'bill_of_supply',
  'credit_note',
  'debit_note',
  'export_invoice',
  'proforma_invoice',
  'quotation',
  'purchase_order',
  'sales_order',
  'delivery_challan',
  'statement',
  'payment_receipt',
  'unknown',
] as const;

export const EDIT_ROOTS = ['document.', 'supplier.', 'buyer.', 'consignee.', 'totals.', 'items.'] as const;

export function leafOf(path: string): string {
  const i = path.lastIndexOf('.');
  return i < 0 ? path : path.slice(i + 1);
}

export function kindOf(path: string): FieldKind {
  const leaf = leafOf(path);
  if (DATE_LEAVES.has(leaf)) return 'date';
  if (leaf === 'gst_rate') return 'rate';
  if (AMOUNT_LEAVES.has(leaf)) return 'amount';
  if (NUMBER_LEAVES.has(leaf)) return 'number';
  if (leaf === 'reverse_charge' || leaf === 'cancelled') return 'bool';
  if (leaf === 'document_type') return 'doctype';
  if (leaf === 'address_lines') return 'lines';
  if (leaf === 'gstin') return 'gstin';
  return 'text';
}

/** A path the server will accept for editing (same rules as processing.apply_edits). */
export function isEditablePath(path: string): boolean {
  if (path.includes('..') || path.includes('__')) return false;
  if (!EDIT_ROOTS.some((r) => path.startsWith(r))) return false;
  return /^[a-z_]+(\.(\d+|[a-z_]+))+$/.test(path);
}

export function getAtPath(root: unknown, path: string): unknown {
  let obj: unknown = root;
  for (const part of path.split('.')) {
    if (obj === null || obj === undefined) return undefined;
    if (/^\d+$/.test(part)) {
      if (!Array.isArray(obj)) return undefined;
      obj = obj[Number(part)];
    } else if (typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, part)) {
      obj = (obj as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return obj;
}

export function isField(v: unknown): v is Field {
  return !!v && typeof v === 'object' && 'status' in v && 'value' in v && 'user_value' in v;
}

export function getField(inv: ExtractedInvoice | null | undefined, path: string): Field | null {
  const v = getAtPath(inv, path);
  return isField(v) ? v : null;
}

/** The value that counts: the reviewer's correction when there is one, else the extracted value. */
export function effectiveValue(f: Field | null | undefined): Field['value'] {
  if (!f) return null;
  return f.user_value !== null && f.user_value !== undefined ? f.user_value : f.value;
}

/** Which method the effective value came from (a correction is always "user"). */
export function effectiveMethod(f: Field | null | undefined): Method | null {
  if (!f) return null;
  if (f.user_value !== null && f.user_value !== undefined) return 'user';
  return f.evidence?.method ?? null;
}

/** Text shown in an editable input for a field value. */
export function toEditText(value: unknown, kind: FieldKind): string {
  if (value === null || value === undefined) return '';
  switch (kind) {
    case 'date':
      return typeof value === 'string' ? formatDate(value) : String(value);
    case 'amount': {
      // every decimal the value has (at least 2): confirming "12.345" with Enter must not save "12.35"
      const decimals = parseIndianNumber(value as string | number)?.split('.')[1]?.length ?? 0;
      return formatIndian(value as string | number, Math.max(2, decimals));
    }
    case 'bool':
      return value === true || value === 'true' ? 'true' : 'false';
    case 'lines':
      return Array.isArray(value) ? value.join('\n') : String(value);
    default:
      return String(value);
  }
}

/** Read-only display of a field value. */
export function displayValue(value: unknown, kind: FieldKind): string {
  if (value === null || value === undefined || value === '') return '—';
  if (kind === 'bool') return value === true || value === 'true' ? 'Yes' : 'No';
  if (kind === 'doctype') return String(value).replace(/_/g, ' ');
  return toEditText(value, kind);
}

export type Parsed = { ok: true; value: string | string[] | null } | { ok: false; error: string };

/** Convert what the reviewer typed into the value sent in PATCH `changes`. Empty clears the correction. */
export function fromEditText(text: string, kind: FieldKind): Parsed {
  const s = text.trim();
  if (kind === 'lines') {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 8);
    return { ok: true, value: lines };
  }
  if (!s) return { ok: true, value: null };
  switch (kind) {
    case 'date': {
      const iso = parseUserDate(s);
      return iso ? { ok: true, value: iso } : { ok: false, error: 'Enter the date as DD-MM-YYYY.' };
    }
    case 'amount':
    case 'number':
    case 'rate': {
      const n = parseIndianNumber(s.replace(/%$/, ''));
      return n !== null ? { ok: true, value: n } : { ok: false, error: 'Enter a number, e.g. 12,34,567.89' };
    }
    case 'bool':
      return { ok: true, value: s === 'true' ? 'true' : 'false' };
    case 'gstin': {
      const g = s.toUpperCase().replace(/\s/g, '');
      return /^[0-9A-Z]{15}$/.test(g) ? { ok: true, value: g } : { ok: false, error: 'A GSTIN has 15 letters and digits.' };
    }
    case 'doctype':
      return (DOCUMENT_TYPES as readonly string[]).includes(s)
        ? { ok: true, value: s }
        : { ok: false, error: 'Choose a document type.' };
    default: {
      const t = s.slice(0, 500);
      return { ok: true, value: /[\uD800-\uDBFF]$/.test(t) ? t.slice(0, -1) : t }; // never half a character
    }
  }
}

/** Issue lookup by field path; an issue on "items.0" also marks every "items.0.*" field and the row. */
export function issuesByPath(issues: Issue[] | null | undefined): Map<string, Issue[]> {
  const map = new Map<string, Issue[]>();
  for (const issue of issues ?? []) {
    for (const p of issue.fields ?? []) {
      const list = map.get(p);
      if (list) list.push(issue);
      else map.set(p, [issue]);
    }
  }
  return map;
}

const SEVERITY_RANK: Record<Severity, number> = { info: 1, warning: 2, error: 3 };

export function worstSeverity(issues: Issue[] | undefined): Severity | null {
  let worst: Severity | null = null;
  for (const i of issues ?? []) {
    if (!worst || SEVERITY_RANK[i.severity] > SEVERITY_RANK[worst]) worst = i.severity;
  }
  return worst;
}

export function issuesFor(map: Map<string, Issue[]>, path: string): Issue[] {
  const own = map.get(path) ?? [];
  const m = /^(items\.\d+)\./.exec(path);
  const row = m ? (map.get(m[1]!) ?? []) : [];
  return row.length ? [...own, ...row] : own;
}

/** Sort issues: errors first, then warnings, then info, keeping server order within a severity. */
export function sortIssues(issues: Issue[]): Issue[] {
  return issues
    .map((issue, i) => ({ issue, i }))
    .sort((a, b) => SEVERITY_RANK[b.issue.severity] - SEVERITY_RANK[a.issue.severity] || a.i - b.i)
    .map((x) => x.issue);
}

/** The field to focus when an issue is clicked: its first path that exists in the form. */
export function issueTarget(issue: Issue, inv: ExtractedInvoice | null): string | null {
  for (const p of issue.fields ?? []) {
    if (getField(inv, p)) return p;
    if (/^items\.\d+$/.test(p) && getAtPath(inv, p)) return `${p}.description`;
  }
  return null;
}

export const DOC_STATUS_LABEL: Record<DocumentStatus, string> = {
  queued: 'Waiting',
  processing: 'Being read',
  needs_review: 'To check',
  auto_ready: 'Ready to approve',
  blocked: 'Must be fixed',
  approved: 'Approved',
  rejected: 'Rejected',
  duplicate: 'Duplicate',
  excluded: 'Not an invoice',
  exported: 'Exported',
  failed: 'Could not be read',
  password_required: 'Needs its password',
  unsupported: 'Wrong file type',
};

export const STATUS_LABEL: Record<FieldStatus, string> = {
  ok: 'Clear',
  uncertain: 'Check this',
  missing: 'Not found',
  invalid: 'Looks wrong',
  conflict: 'Two readings',
  corrected: 'Corrected',
};

export const METHOD_LABEL: Record<Method, string> = {
  pdf_text: 'From the PDF',
  ocr: 'From the scan',
  qr: 'From the QR code',
  derived: 'Worked out',
  learned: 'Learned',
  config: 'From settings',
  user: 'Typed in',
};

// ------------------------------------------------------------------------------------------ form layout
export interface FieldDef {
  key: string;
  label: string;
  /** shown only when it has a value or an issue, or "show all fields" is on */
  secondary?: boolean;
}

export interface GroupDef {
  id: string;
  title: string;
  root: 'document' | 'supplier' | 'buyer' | 'consignee' | 'totals';
  fields: FieldDef[];
}

const PARTY_FIELDS: FieldDef[] = [
  { key: 'legal_name', label: 'Name' },
  { key: 'gstin', label: 'GSTIN' },
  { key: 'state_code', label: 'State code' },
  { key: 'state', label: 'State', secondary: true },
  { key: 'trade_name', label: 'Trade name', secondary: true },
  { key: 'pan', label: 'PAN', secondary: true },
  { key: 'address_lines', label: 'Address', secondary: true },
  { key: 'pincode', label: 'PIN code', secondary: true },
  { key: 'phone', label: 'Phone', secondary: true },
  { key: 'email', label: 'Email', secondary: true },
  { key: 'bank_account', label: 'Bank account', secondary: true },
  { key: 'bank_ifsc', label: 'IFSC', secondary: true },
];

export const GROUPS: GroupDef[] = [
  {
    id: 'document',
    title: 'Document',
    root: 'document',
    fields: [
      { key: 'document_type', label: 'Type' },
      { key: 'invoice_number', label: 'Invoice no.' },
      { key: 'invoice_date', label: 'Invoice date' },
      { key: 'place_of_supply_code', label: 'Place of supply (code)' },
      { key: 'place_of_supply', label: 'Place of supply', secondary: true },
      { key: 'reverse_charge', label: 'Reverse charge' },
      { key: 'due_date', label: 'Due date', secondary: true },
      { key: 'original_invoice_number', label: 'Original invoice no.', secondary: true },
      { key: 'original_invoice_date', label: 'Original invoice date', secondary: true },
      { key: 'note_reason', label: 'Note reason', secondary: true },
      { key: 'po_number', label: 'PO no.', secondary: true },
      { key: 'po_date', label: 'PO date', secondary: true },
      { key: 'reference_number', label: 'Reference no.', secondary: true },
      { key: 'irn', label: 'IRN', secondary: true },
      { key: 'ack_number', label: 'Ack no.', secondary: true },
      { key: 'ack_date', label: 'Ack date', secondary: true },
      { key: 'eway_bill_number', label: 'E-way bill no.', secondary: true },
      { key: 'challan_number', label: 'Challan no.', secondary: true },
      { key: 'currency', label: 'Currency', secondary: true },
      { key: 'exchange_rate', label: 'Exchange rate', secondary: true },
      { key: 'copy_marking', label: 'Copy marking', secondary: true },
      { key: 'cancelled', label: 'Cancelled', secondary: true },
    ],
  },
  { id: 'supplier', title: 'Supplier', root: 'supplier', fields: PARTY_FIELDS },
  { id: 'buyer', title: 'Buyer', root: 'buyer', fields: PARTY_FIELDS },
  {
    id: 'consignee',
    title: 'Consignee',
    root: 'consignee',
    fields: PARTY_FIELDS.map((f) => ({ ...f, secondary: true })),
  },
  {
    id: 'totals',
    title: 'Totals',
    root: 'totals',
    fields: [
      { key: 'taxable_amount', label: 'Taxable amount' },
      { key: 'cgst', label: 'CGST' },
      { key: 'sgst', label: 'SGST' },
      { key: 'igst', label: 'IGST' },
      { key: 'utgst', label: 'UTGST', secondary: true },
      { key: 'cess', label: 'Cess', secondary: true },
      { key: 'subtotal', label: 'Subtotal', secondary: true },
      { key: 'total_discount', label: 'Discount', secondary: true },
      { key: 'freight', label: 'Freight', secondary: true },
      { key: 'packing', label: 'Packing', secondary: true },
      { key: 'other_charges', label: 'Other charges', secondary: true },
      { key: 'tcs', label: 'TCS', secondary: true },
      { key: 'tds', label: 'TDS', secondary: true },
      { key: 'round_off', label: 'Round off' },
      { key: 'grand_total', label: 'Grand total' },
      { key: 'amount_in_words', label: 'Amount in words', secondary: true },
    ],
  },
];

export const ITEM_COLUMNS: FieldDef[] = [
  { key: 'description', label: 'Description' },
  { key: 'hsn_sac', label: 'HSN/SAC' },
  { key: 'quantity', label: 'Qty' },
  { key: 'uom', label: 'UoM' },
  { key: 'rate', label: 'Rate' },
  { key: 'discount', label: 'Disc.' },
  { key: 'taxable_value', label: 'Taxable' },
  { key: 'gst_rate', label: 'GST %' },
  { key: 'cgst', label: 'CGST' },
  { key: 'sgst', label: 'SGST' },
  { key: 'igst', label: 'IGST' },
  { key: 'line_total', label: 'Total' },
];

/** Whether a field row should be shown in the compact form. */
export function isVisible(def: FieldDef, value: unknown, issues: Issue[], showAll: boolean): boolean {
  if (showAll || !def.secondary) return true;
  if (issues.length) return true;
  if (Array.isArray(value)) return value.length > 0;
  return value !== null && value !== undefined && value !== '';
}

/** Every evidence box on a page, for the faint "all boxes" overlay. */
export function evidenceBoxes(inv: ExtractedInvoice | null, page: number): { path: string; bbox: BBox }[] {
  if (!inv) return [];
  const out: { path: string; bbox: BBox }[] = [];
  const add = (path: string, f: Field | null): void => {
    const ev = f?.evidence;
    if (ev?.bbox && ev.page === page) out.push({ path, bbox: ev.bbox });
  };
  for (const g of GROUPS) {
    for (const def of g.fields) add(`${g.root}.${def.key}`, getField(inv, `${g.root}.${def.key}`));
  }
  inv.items.forEach((it, i) => {
    if (it.removed) return;
    for (const c of ITEM_COLUMNS) add(`items.${i}.${c.key}`, getField(inv, `items.${i}.${c.key}`));
  });
  return out;
}

/** Clamp a page-relative box to 0..1 and return CSS percentages for an overlay. */
export function bboxStyle(b: BBox): { left: string; top: string; width: string; height: string } {
  const c = (v: number): number => Math.max(0, Math.min(1, v));
  const x0 = c(Math.min(b.x0, b.x1));
  const x1 = c(Math.max(b.x0, b.x1));
  const y0 = c(Math.min(b.y0, b.y1));
  const y1 = c(Math.max(b.y0, b.y1));
  const pct = (v: number): string => `${(v * 100).toFixed(3)}%`;
  return { left: pct(x0), top: pct(y0), width: pct(x1 - x0), height: pct(y1 - y0) };
}

// ------------------------------------------------------------------------------------------ review order
/** Every field path in the order the review form shows them (header groups, then line items by column). */
export function fieldOrder(inv: ExtractedInvoice | null | undefined): string[] {
  if (!inv) return [];
  const out: string[] = [];
  for (const g of GROUPS) {
    if (!getAtPath(inv, g.root)) continue;
    for (const f of g.fields) out.push(`${g.root}.${f.key}`);
  }
  inv.items.forEach((it, i) => {
    if (it.removed) return;
    for (const c of ITEM_COLUMNS) out.push(`items.${i}.${c.key}`);
  });
  return out;
}

const DOUBTFUL: ReadonlySet<FieldStatus> = new Set(['uncertain', 'missing', 'invalid', 'conflict']);
/** Usually not printed at all; their absence is normal (reverse charge not shown means "No"). */
const OFTEN_ABSENT = /^(document\.reverse_charge|items\.\d+\.(discount|cgst|sgst|igst|uom))$/;
const SECONDARY: ReadonlySet<string> = new Set(
  GROUPS.flatMap((g) => g.fields.filter((f) => f.secondary).map((f) => `${g.root}.${f.key}`)),
);

const has = (inv: ExtractedInvoice, path: string): boolean => {
  const f = getField(inv, path);
  const v = f ? effectiveValue(f) : null;
  return v !== null && v !== '' && Number(v) !== 0;
};

/**
 * Nothing is missing when the invoice does not need the value: CGST and SGST on a bill that charges IGST (and the
 * other way round), or a line's total when its taxable value was read.
 */
function notNeeded(inv: ExtractedInvoice, path: string): boolean {
  const [igst, cgst] = [has(inv, 'totals.igst'), has(inv, 'totals.cgst')];
  const [sgst, utgst] = [has(inv, 'totals.sgst'), has(inv, 'totals.utgst')];
  if (path === 'totals.cgst') return igst && !sgst && !utgst;
  if (path === 'totals.sgst') return igst ? !cgst : utgst;
  if (path === 'totals.igst') return cgst && (sgst || utgst);
  const line = /^items\.(\d+)\.line_total$/.exec(path);
  return !!line && has(inv, `items.${line[1]}.taxable_value`);
}

/**
 * Fields a reviewer still has to look at, in form order: a doubtful reading (uncertain, missing, invalid,
 * conflicting) not yet resolved by the reviewer, or a field with an error or warning. An empty optional field with
 * nothing wrong is not listed; neither is one with an unsaved edit.
 */
export function attentionPaths(
  inv: ExtractedInvoice | null | undefined,
  issues: Map<string, Issue[]>,
  drafts: Record<string, unknown> = {},
): string[] {
  return fieldOrder(inv).filter((path) => {
    if (path in drafts) return false;
    const sev = worstSeverity(issuesFor(issues, path));
    if (sev === 'error' || sev === 'warning') return true;
    const f = getField(inv, path);
    if (!f || f.user_value !== null || !DOUBTFUL.has(f.status)) return false;
    return !(f.status === 'missing' && (SECONDARY.has(path) || OFTEN_ABSENT.test(path) || notNeeded(inv!, path)));
  });
}

/** The next (or previous) path to check after ``current``, wrapping around; null when nothing is left. */
export function nextAttention(order: string[], attention: string[], current: string | null, dir: 1 | -1): string | null {
  if (!attention.length) return null;
  const at = current ? order.indexOf(current) : -1;
  if (dir === 1) return attention.find((p) => order.indexOf(p) > at) ?? attention[0]!;
  const before = attention.filter((p) => at < 0 || order.indexOf(p) < at);
  return before[before.length - 1] ?? attention[attention.length - 1]!;
}

const HEAD_LABEL = new Map<string, string>(
  GROUPS.flatMap((g) => g.fields.map((f) => [`${g.root}.${f.key}`, g.root === 'document' || g.root === 'totals' ? f.label : `${g.title} ${f.label}`] as const)),
);
const ITEM_LABEL = new Map(ITEM_COLUMNS.map((c) => [c.key, c.label]));

/** A field in words: "Supplier GSTIN", "Line 3 GST %". */
export function pathLabel(path: string): string {
  const m = /^items\.(\d+)\.(\w+)$/.exec(path);
  if (m) return `Line ${Number(m[1]) + 1} ${ITEM_LABEL.get(m[2]!) ?? m[2]!.replace(/_/g, ' ')}`;
  return HEAD_LABEL.get(path) ?? path.replace(/^.*\./, '').replace(/_/g, ' ');
}
