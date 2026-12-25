/**
 * Types for the firm-local API (services/local-api). The Python source is the contract; these types mirror
 * routes_auth.py, routes_admin.py, routes_docs.py, routes_license.py and invoice_engine/models.py.
 * Money values arrive as JSON strings (Decimal) or numbers; never do arithmetic on them as floats for totals.
 */

// ------------------------------------------------------------------------------------------ errors
export interface ApiErrorDetail {
  code: string;
  message: string;
  /** extra keys: current_version (stale), locked_by and locked_by_name (locked), errors (has_errors / invalid_request), license_state */
  [extra: string]: unknown;
}

// ------------------------------------------------------------------------------------------ health / licence
export type LicenseState =
  | 'unlicensed'
  | 'invalid'
  | 'clock_error'
  | 'not_yet_valid'
  | 'active'
  | 'grace'
  | 'expired'
  | 'suspended';

export interface Health {
  status: string;
  version: string;
  setup_required: boolean;
  license?: { state: LicenseState; read_only: boolean };
}

/**
 * Licence status. Every user gets the first five fields (can they work, and is payment due); the rest only reach a
 * Firm Admin.
 */
export interface License {
  state: LicenseState;
  read_only: boolean;
  message: string | null;
  /** End of the paid period; null when the licence has no end date (or none is installed). */
  valid_until: string | null;
  /** Null when there is no end date. */
  grace_until: string | null;
  /** Last date a release may carry and still be included in this licence; null: every update is included. */
  updates_until?: string | null;
  detail?: string | null;
  firm_name?: string | null;
  plan?: string | null;
  seats?: number | null;
  license_id?: string | null;
  installation_id?: string | null;
  server_configured?: boolean;
  last_refresh_at?: string | null;
  last_refresh_error?: string | null;
}

/** seat: used the app within the idle time; idle: signed in but not lately (holds no seat); out: not signed in. */
export type SeatState = 'seat' | 'idle' | 'out';

export interface SeatHolder {
  id: string;
  username: string;
  display_name: string;
  role: Role;
  active: boolean;
  seat: SeatState;
  /** Latest use of a live sign-in, else the last sign-in. */
  last_active_at: string | null;
  /** Earliest live sign-in. */
  signed_in_at: string | null;
  sign_ins: number;
  /** What each live sign-in reported itself as, e.g. "desktop/0.1.0". */
  clients: string[];
}

export interface LicenseSeats {
  seats: number | null;
  in_use: number;
  idle_minutes: number;
  people: SeatHolder[];
}

/** Signature check of a downloaded installer on the server ("not_checked" off Windows). */
export type AuthenticodeStatus = 'valid' | 'invalid' | 'unsigned' | 'not_checked';

/** The newest release the server's agent found (routes_license.py `_update_info`). */
export interface UpdateRelease {
  version: string | null;
  notes: string | null;
  released_at: string | null;
  min_supported_version: string | null;
  rollback_to: string | null;
  newer: boolean | null;
  /** This version is older than the oldest one still supported, and the licence includes the release. */
  must_update: boolean | null;
  /** False when the release is dated after the licence's updates_until: it is not downloaded. */
  included: boolean;
  updates_until: string | null;
  /** Downloaded to the server and its SHA-256 matched the signed manifest. */
  downloaded: boolean;
  file: string | null;
  size: number | null;
  sha256: string | null;
  sha256_verified: boolean | null;
  authenticode: AuthenticodeStatus | null;
}

/** Written by the installer's update task (`<data>/update/apply-result.json`). */
export interface UpdateApplyResult {
  version: string | null;
  status: 'running' | 'installed' | 'failed' | null;
  /** While running: the file is being checked, then the installer runs (the API is down for part of it). */
  step?: 'checking' | 'installing' | null;
  message: string | null;
  finished_at: string | null;
}

/** Written by POST /api/updates/install for the update task (`<data>/update/apply-request.json`). */
export interface UpdateApplyRequest {
  version: string | null;
  file: string | null;
  sha256: string | null;
  size: number | null;
  requested_at: string | null;
}

export interface UpdatesInfo {
  current_version: string;
  update: UpdateRelease | null;
  /** Why the server's update task would refuse this installer (its publisher signature), or null. */
  install_blocked?: { code: string; message: string } | null;
  /** The licence server refused to renew this version until it is updated; the current licence is kept. */
  update_required: { min_supported_version: string | null; message?: string | null } | null;
  last_check_at: string | null;
  last_error: string | null;
  apply: UpdateApplyResult | null;
  apply_request: UpdateApplyRequest | null;
}

// ------------------------------------------------------------------------------------------ users / auth
export type Role = 'firm_admin' | 'reviewer' | 'user';
export type Permission =
  | 'manage_users'
  | 'manage_companies'
  | 'manage_settings'
  | 'view_audit'
  | 'upload'
  | 'review'
  | 'approve'
  | 'export'
  | 'backup'
  | 'view';

export interface User {
  id: string;
  username: string;
  display_name: string;
  role: Role;
  active: boolean;
  totp_enabled: boolean;
  /** Set by a Firm Admin: this person must use two-step sign-in and cannot turn it off. */
  totp_required: boolean;
  /** Required but not set up yet: nothing else is allowed until it is. */
  totp_setup_required: boolean;
  must_change_password: boolean;
  permissions: Permission[];
  last_login_at: string | null;
  recovery_codes_left: number | null;
  /**
   * In the users list (Firm Admins only): the client companies this person sees. `null` for a Firm Admin, who sees
   * every company. Not sent for the signed-in person.
   */
  company_ids?: string[] | null;
}

/** One person read from a filled-in Users template (nothing is created until the Firm Admin confirms). */
export interface ImportedPerson {
  /** The row number the spreadsheet shows. */
  row: number | null;
  username: string;
  display_name: string;
  /** null: the Role cell was not understood (see problems). */
  role: Role | null;
  company_ids: string[];
  totp_required: boolean;
  /** As typed in the file; null means the app makes one. */
  password: string | null;
  /** Empty: this person can be created. */
  problems: string[];
}

/** A person created from the template, with the temporary password to hand them (shown once). */
export type CreatedUser = User & { temporary_password: string; password_made_here: boolean };

export interface TotpSetup {
  secret: string;
  uri: string;
  /** PNG data URL of the setup URI as a QR code, made on the server; null if it could not be made */
  qr_png: string | null;
}

// ------------------------------------------------------------------------------------------ companies
export type VoucherCategory = 'sales' | 'purchase' | 'credit_note' | 'debit_note';

export interface CompanySettings {
  received_credit_note_as: VoucherCategory;
}

export interface Company {
  id: string;
  name: string;
  gstins: string[];
  aliases: string[];
  pans: string[];
  state_code: string | null;
  ledger_mapping: Record<string, unknown>;
  settings: CompanySettings;
  archived: boolean;
  /** Set when the company's TallyPrime masters were read; exports are then checked against them. */
  tally_masters: TallyMastersInfo | null;
  /**
   * Masters created in the client's Tally after its file was read, added here by name. Exports count them as present.
   * Reading the file again drops the ones the new file holds.
   */
  added_masters: AddedMaster[];
  /**
   * Who works on the company (user ids), besides the Firm Admins, who see every company. Given to Firm Admins only;
   * `null` for everyone else. Everyone else sees only the companies they are listed for.
   */
  people: string[] | null;
  version: number;
}

export interface TallyMastersInfo {
  imported_at: string | null;
  counts: Record<string, number>;
  /** The transactions read last, or null when none were. */
  transactions?: TallyTransactions | null;
  /** Transactions can be added without choosing the masters file again. */
  can_add_transactions?: boolean;
}

/** What a transactions export held. The vouchers themselves are not kept, only one line per bill. */
export interface TallyTransactions {
  read_at: string;
  vouchers: number;
  bills: number;
  /** ISO dates of the first and last voucher. */
  date_from: string | null;
  date_to: string | null;
  /** Suppliers whose bills all go to one expense ledger. */
  suppliers: number;
  with_items: number;
  without_items: number;
  tds_on_bill: number;
  /** Bills read from files before, counted with these (absent from versions before 0.6). */
  bills_before?: number;
}

/** One possible answer to a question the Tally files leave open; `apply` goes into the ledger settings. */
export interface TallyChoice {
  label: string;
  detail: string | null;
  apply: Record<string, unknown>;
}

/** Something about the company's books its Tally files do not settle. */
export interface TallyQuestion {
  id: string;
  text: string;
  help: string | null;
  options: TallyChoice[];
  /** The option most of the vouchers point to; null: the person must choose. */
  default: number | null;
}

/** The kinds of master an export names, as the server keys them. */
export type MasterKind = 'Ledger' | 'Voucher type' | 'Stock item' | 'Unit' | 'Godown';

/** The Tally group a ledger added by hand was created under ("Other" for any other group). */
export type LedgerGroup =
  | 'Sundry Creditors'
  | 'Sundry Debtors'
  | 'Purchase Accounts'
  | 'Sales Accounts'
  | 'Direct Expenses'
  | 'Indirect Expenses'
  | 'Indirect Incomes'
  | 'Duties & Taxes'
  | 'Other';

/** A master created in the client's Tally after its file was read. */
export interface AddedMaster {
  kind: MasterKind;
  name: string;
  under: LedgerGroup | null;
  gstin: string | null;
  /** Set by the server when it is first saved. */
  added_at?: string | null;
}

/** GET /api/companies/{id}/masters: the names read from the Tally file, by kind, and those added by hand. */
export interface CompanyMasters {
  imported_at: string | null;
  names: Partial<Record<MasterKind, string[]>>;
  added: AddedMaster[];
}

/** One masters file read: what it looks like (All Masters, Accounting Masters, …) and how many masters. */
export interface TallyMastersSource {
  label: string;
  masters: number;
  kinds: Record<string, number>;
  /** Masters of a kind the app uses (ledgers, groups, stock items and groups, units, voucher types, GST registration). */
  used: number;
  /** Masters already read from an earlier file. The rest are kinds no invoice needs (e.g. income-tax slabs). */
  repeated: number;
}

/** What TallyPrime masters exports suggest for a company. Save the company with `import_id` to keep the names. */
export interface TallyMastersSuggestion {
  import_id: string;
  /** The files read, in the order chosen. A master found in more than one file is counted once in `counts`. */
  sources: TallyMastersSource[];
  gstins: string[];
  state_code: string | null;
  pans: string[];
  /** Only the ledger settings the file decided; merge into the company's settings. */
  ledger_mapping: Record<string, unknown>;
  notes: string[];
  counts: Record<string, number>;
  /** The master names read, by kind: to find a name and check typed ones before the company is saved. */
  names?: Partial<Record<MasterKind, string[]>>;
  questions: TallyQuestion[];
  transactions: TallyTransactions | null;
  /** Names changed in Tally since the company's last reading, by kind: the name read before → its name now. */
  renamed?: Partial<Record<MasterKind, Record<string, string>>>;
}

/** GET /api/companies/{id}/memory: how the company books, the bills it is known from, and what a person chose. */
export interface CompanyMemory {
  version: number;
  coverage: {
    masters_at: string | null;
    transactions_at: string | null;
    /** ISO dates of the first and last voucher read. */
    date_from: string | null;
    date_to: string | null;
    /** Months ("2026-08") between them that no file covered. */
    missing_months: string[];
    /** Newer files are worth reading. */
    due: boolean;
  };
  /** Bills kept, those counted for the habits, and those kept by an older version without how they were booked. */
  bills: { kept: number; counted: number; without_ways: number };
  habits: MemoryHabit[];
  /** Settings that still use a name Tally no longer has, in plain words. */
  gone: string[];
  suppliers: MemorySupplier[];
  suppliers_total: number;
}

export interface MemoryHabit {
  key: string;
  name: string | null;
  /** The setting, in plain words. */
  setting: string;
  /** What most bills in Tally show; null when they do not agree. */
  tally: string | null;
  bills: number;
  of: number;
  agrees: boolean | null;
  /** ISO date a person chose it here; reading files again then leaves it. */
  chosen_on: string | null;
  /** How and when the way of booking changed. */
  changed: string | null;
  can_follow: boolean;
}

export interface MemorySupplier {
  party: string;
  /** The rule in the settings: a ledger, "*" for the purchase ledger, or null for none. */
  ledger: string | null;
  bills: number;
  /** Where its bills in Tally went ("*": the purchase ledger, "": several ledgers on one bill). */
  seen: { ledger: string; bills: number }[];
  last: string | null;
  chosen_on: string | null;
  changed: string | null;
  can_follow: boolean;
}

export interface CompanyInput {
  name: string;
  gstins: string[];
  aliases: string[];
  pans: string[];
  state_code: string | null;
  ledger_mapping: Record<string, unknown> | null;
  settings: CompanySettings | null;
}

// ------------------------------------------------------------------------------------------ batches
export type BatchStatus = 'open' | 'paused' | 'cancelled' | 'done';

export interface Batch {
  id: string;
  company_id: string;
  name: string;
  status: BatchStatus;
  created_at: string;
  documents_by_status: Partial<Record<DocumentStatus, number>>;
  documents: number;
}

export interface UploadResult {
  accepted: DocumentSummary[];
  rejected: { name: string; reason: string }[];
}

// ------------------------------------------------------------------------------------------ documents
export type DocumentStatus =
  | 'queued'
  | 'processing'
  | 'needs_review'
  | 'auto_ready'
  | 'blocked'
  | 'approved'
  | 'rejected'
  | 'duplicate'
  | 'excluded'
  | 'exported'
  | 'failed'
  | 'password_required'
  | 'unsupported';

export interface DocumentSummary {
  id: string;
  batch_id: string;
  company_id: string;
  original_name: string;
  part_index: number;
  pages: [number | null, number | null];
  page_count: number | null;
  /** A reviewer split or joined its pages, so reading again keeps them as they are. */
  pages_fixed: boolean;
  status: DocumentStatus;
  status_reason: string | null;
  route: string | null;
  score: number | null;
  category: VoucherCategory | null;
  invoice_number: string | null;
  invoice_date: string | null;
  grand_total: string | null;
  supplier: string | null;
  buyer: string | null;
  duplicates: number;
  version: number;
  /** Someone else's review lock (or your own): who has it open right now. */
  locked_by: string | null;
  locked_by_name: string | null;
  updated_at: string | null;
}

/** The answer to "open the next invoice nobody else has open" (POST /api/documents/claim-next). */
export interface ClaimResult {
  /** The first document not open elsewhere (its review lock is now yours), or null when none is left. */
  document_id: string | null;
  /** Invoices passed over because a colleague has them open. */
  skipped: { id: string; locked_by_name: string | null }[];
}

export interface DocumentList {
  total: number;
  /** Documents per status for the same company / batch / search, ignoring the status filter. */
  counts: Partial<Record<DocumentStatus, number>>;
  items: DocumentSummary[];
}

export type DocumentSort = 'created' | 'invoice_date' | 'total' | 'status' | 'name';

export interface Classification {
  category: VoucherCategory | null;
  detected_category: VoucherCategory | null;
  override_category: VoucherCategory | null;
  perspective: 'supplier' | 'buyer' | null;
  confidence: number;
  evidence: string[];
  needs_review: boolean;
  reason: string | null;
  suggested_category: VoucherCategory | null;
}

export interface DuplicateCandidate {
  kind: string;
  document_id: string;
  score: number;
  detail: string;
}

/** One invoice of an uploaded file, as listed with each of its siblings. */
export interface FilePart {
  id: string;
  pages: [number | null, number | null];
  status: DocumentStatus;
  invoice_number: string | null;
  supplier: string | null;
  version: number;
}

export interface DocumentDetail extends DocumentSummary {
  /** Every invoice of the same uploaded file in page order, this one included. */
  file_parts: FilePart[];
  extraction: ExtractedInvoice | null;
  classification: Classification | null;
  duplicate_candidates: DuplicateCandidate[] | null;
  duplicate_of: string | null;
  file_kind: string | null;
  sha256: string;
  engine_version: string | null;
  processing_seconds: number | null;
  reviewed_by: string | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
  exported_in: string | null;
}

export interface BulkApproveResult {
  approved: string[];
  skipped: string[];
}

// ------------------------------------------------------------------------------------------ extraction
export type Method = 'pdf_text' | 'ocr' | 'qr' | 'derived' | 'learned' | 'config' | 'user';
export type FieldStatus = 'ok' | 'uncertain' | 'missing' | 'invalid' | 'conflict' | 'corrected';
export type Severity = 'error' | 'warning' | 'info';

export interface BBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Evidence {
  method: Method;
  page: number | null;
  bbox: BBox | null;
  confidence: number | null;
  raw_text: string | null;
  rule: string | null;
}

export type FieldValue = string | number | boolean | null;

export interface Field<T extends FieldValue = FieldValue> {
  value: T | null;
  raw: string | null;
  evidence: Evidence | null;
  status: FieldStatus;
  messages: string[];
  candidates: unknown[];
  user_value: T | null;
}

export interface Party {
  legal_name: Field<string>;
  trade_name: Field<string>;
  gstin: Field<string>;
  pan: Field<string>;
  address_lines: string[];
  address_evidence: Evidence | null;
  shipping_address_lines: string[];
  state: Field<string>;
  state_code: Field<string>;
  pincode: Field<string>;
  country: Field<string>;
  phone: Field<string>;
  email: Field<string>;
  bank_account: Field<string>;
  bank_ifsc: Field<string>;
}

export interface LineItem {
  index: number;
  description: Field<string>;
  product_code: Field<string>;
  hsn_sac: Field<string>;
  quantity: Field<string>;
  uom: Field<string>;
  rate: Field<string>;
  gross_amount: Field<string>;
  discount: Field<string>;
  taxable_value: Field<string>;
  gst_rate: Field<string>;
  cgst: Field<string>;
  sgst: Field<string>;
  utgst: Field<string>;
  igst: Field<string>;
  cess: Field<string>;
  line_total: Field<string>;
  page: number | null;
  bbox: BBox | null;
  /** Removed by a reviewer: kept with what was read and its evidence, but ignored by checks and exports. */
  removed?: boolean;
  /** Typed in by a reviewer: user values only, nothing on the page. */
  added_by_user?: boolean;
}

export interface Totals {
  subtotal: Field<string>;
  gross_amount: Field<string>;
  total_discount: Field<string>;
  taxable_amount: Field<string>;
  cgst: Field<string>;
  sgst: Field<string>;
  utgst: Field<string>;
  igst: Field<string>;
  cess: Field<string>;
  freight: Field<string>;
  packing: Field<string>;
  other_charges: Field<string>;
  tds: Field<string>;
  tcs: Field<string>;
  round_off: Field<string>;
  grand_total: Field<string>;
  amount_in_words: Field<string>;
  amount_in_words_value: Field<string>;
  advance_received: Field<string>;
  amount_paid: Field<string>;
  outstanding: Field<string>;
}

export interface DocumentInfo {
  document_type: Field<string>;
  invoice_number: Field<string>;
  invoice_date: Field<string>;
  due_date: Field<string>;
  reference_number: Field<string>;
  po_number: Field<string>;
  po_date: Field<string>;
  sales_order_number: Field<string>;
  challan_number: Field<string>;
  eway_bill_number: Field<string>;
  irn: Field<string>;
  ack_number: Field<string>;
  ack_date: Field<string>;
  original_invoice_number: Field<string>;
  original_invoice_date: Field<string>;
  note_reason: Field<string>;
  currency: Field<string>;
  exchange_rate: Field<string>;
  place_of_supply: Field<string>;
  place_of_supply_code: Field<string>;
  reverse_charge: Field<boolean>;
  copy_marking: Field<string>;
  cancelled: Field<boolean>;
}

export interface Issue {
  code: string;
  severity: Severity;
  message: string;
  fields: string[];
  expected: string | null;
  actual: string | null;
}

export interface ExtractedInvoice {
  schema_version: number;
  document: DocumentInfo;
  supplier: Party;
  buyer: Party;
  consignee: Party;
  items: LineItem[];
  tax_summary: unknown[];
  totals: Totals;
  issues: Issue[];
  page_range: [number, number];
  text_source: string;
  ocr_mean_confidence: number | null;
  qr_payload: Record<string, unknown> | null;
  engine_version: string;
}

// ------------------------------------------------------------------------------------------ booking in Tally
/** GET /api/documents/{id}/booking: the voucher as an export would write it. */
export interface Booking {
  /** The company's Tally masters were read, so names are checked (`known` is null otherwise). */
  checked: boolean;
  problems: { code: string; message: string; severity: string }[];
  category: VoucherCategory | null;
  voucher_type: string | null;
  entries: { ledger: string; amount: string; dr_cr: 'Dr' | 'Cr'; known: boolean | null }[];
  items: { description: string; stock_item: string; unit: string; known: boolean | null; similar: string[] }[];
  party: { ledger: string; printed: string | null; gstin: string | null; known: boolean | null; similar: string[] } | null;
  /** What chose the purchase side's ledger: this bill, its supplier, its SAC code, or (null) the purchase ledger. */
  ledger_from: 'bill' | 'supplier' | 'sac' | null;
  bill_ledger: string | null;
  supplier_ledger: string | null;
  /** The party's past bills in the client's Tally, within a year of this one; null when there are none. */
  history?: PartyHistory | null;
  /** A bill in the client's Tally that looks like this one by number, or by party, date and total. */
  in_tally: { party: string; number: string | null; date: string; amount: string; match: 'same' | 'other_total' | 'no_number' } | null;
  /** The document's version after a change. */
  version?: number;
}

export interface PartyHistory {
  bills: number;
  last: { number: string | null; date: string; amount: string }[];
  /** The first and last of them, DD-MM-YYYY: within a year of this bill's date. */
  date_from: string;
  date_to: string;
  /** Where they went, most used first ("*": the purchase ledger). */
  ledgers: { ledger: string; bills: number }[];
  /** Stock items on them, most used first. */
  items: string[];
  low: string | null;
  high: string | null;
}

/** PATCH /api/documents/{id}/booking: only what is sent changes. */
export interface BookingChange {
  ledger?: string;
  for_supplier?: boolean;
  party_ledger?: string;
  stock_items?: Record<string, string>;
}

// ------------------------------------------------------------------------------------------ exports
export interface ExportSummary {
  workbooks: { name: string; vouchers: number; rows: number }[];
  warnings: string[];
  masters: Record<string, string[]>;
  /** Masters the export needs that are not in the company's imported Tally masters (null: none imported). */
  masters_missing?: Record<string, string[]> | null;
  masters_checked_at?: string | null;
  /**
   * The missing masters as a second workbook to import before the vouchers (sha256 null: nothing could be put in
   * it), and the names left to create by hand. Null when nothing is missing or it is not known.
   */
  masters_file?: {
    created: Record<string, string[]>;
    by_hand: Record<string, string[]>;
    sha256: string | null;
  } | null;
  excluded: { document_id: string; name: string; reasons: string[] }[];
  tally_import_verified: boolean;
  /** How the bills were put into Tally for this export (missing: made before exports asked). */
  choices?: ExportChosen;
}

export type BillKind = 'purchase' | 'sales' | 'credit_note' | 'debit_note';

/** What an export was made with. Null: the question did not apply (no goods bills, no purchases). */
export interface ExportChosen {
  kinds: BillKind[];
  with_items: boolean | null;
  godown: string | null;
  bill_by_bill: boolean;
  deduct_tds: boolean | null;
  voucher_types: Partial<Record<BillKind, string>>;
}

/** The answers sent with a new export. A missing answer means the company's usual way. */
export interface ExportChoices {
  kinds?: BillKind[];
  with_items?: boolean;
  godown?: string;
  bill_by_bill?: boolean;
  deduct_tds?: boolean;
  voucher_types?: Partial<Record<BillKind, string>>;
  /** Make these the company's usual way. */
  remember?: boolean;
}

/** What to ask before exporting the approved bills of some dates, with the company's usual answers. */
export interface ExportPlan {
  count: number;
  bills: Partial<Record<BillKind, number>>;
  /** Bills with at least one line counted in a quantity, by kind. */
  goods_bills: Partial<Record<BillKind, number>>;
  /** Approved bills whose kind is not decided (not exported). */
  unclassified: number;
  with_items: { usual: boolean; why: string | null; warn_with: string | null; batch_items: number };
  /** The client's godowns (empty: its Tally files were not read, or it has none). */
  godowns: string[];
  godown: string;
  bill_by_bill: boolean;
  tds: { possible: boolean; usual: boolean };
  /** For each kind in the export: the voucher type usually used, and the client's types of that kind. */
  voucher_types: Partial<Record<BillKind, { usual: string; options: string[] }>>;
  tally_read: boolean;
}

export interface ExportRecord {
  id: string;
  company_id: string;
  created_at: string;
  exported: number;
  excluded: number;
  sha256: string;
  /** xlsx: one Tally workbook. zip: a package of several workbooks, from before exports became a single file. */
  file_kind: 'xlsx' | 'zip';
  summary: ExportSummary;
}

// ------------------------------------------------------------------------------------------ admin
export interface AuditEntry {
  id: number;
  ts: string;
  user: string | null;
  action: string;
  entity: string | null;
  entity_id: string | null;
  details: Record<string, unknown> | null;
}

export interface AuditVerify {
  intact: boolean;
  first_broken_id: number | null;
}

export interface Onboarding {
  companies: number;
  users: number;
  documents: number;
  approved_or_exported: number;
  exports: number;
  my_totp_enabled: boolean;
  /** Only for users who may take backups. */
  last_backup_at: string | null;
}

export interface Dashboard {
  onboarding: Onboarding;
  documents_by_status: Partial<Record<DocumentStatus, number>>;
  queue: { queued: number; running: number; failed: number };
  average_processing_seconds: number;
  recent_batches: { id: string; name: string; status: BatchStatus; company_id: string; created_at: string }[];
}

export interface BackupInfo {
  name: string;
  created_at: string;
  size_bytes: number;
  files: number;
  schema_revision: string | null;
}

export interface BackupList {
  folder: string;
  automatic_every_hours: number;
  keep_automatic: number;
  backups: BackupInfo[];
}

export interface OutboundEndpoint {
  purpose: string;
  url: string | null;
  sends: string[];
  never_sends: string[];
}

export interface Privacy {
  processing: string;
  data_location: string;
  database: string;
  api_bind_address: string;
  outbound_endpoints: OutboundEndpoint[];
  telemetry: string;
  ai_services: string;
  retention: { days: number; policy: string; backups: string };
}

/** A correction remembered for one supplier (GET /api/companies/{id}/rules). */
export interface LearnedRule {
  id: string;
  supplier_gstin: string;
  field: string;
  original: string;
  value: string;
  confirmations: number;
  version: number;
  active: boolean;
  created_at: string;
  created_by: string;
}
