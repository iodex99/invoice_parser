/**
 * The "Good to know" part of Help: what each label means, grouped by topic, with search, a topic filter and sorting
 * (pure, unit-tested). Text in `**…**` is shown in bold.
 */
import type { DocumentStatus, FieldStatus, Method } from '@invoice-parser/shared-types';
import { matches } from './access';
import { DOC_STATUS_LABEL, METHOD_LABEL, STATUS_LABEL } from './fields';

export type GlossTopicId = 'flow' | 'phone' | 'doc' | 'field' | 'src' | 'terms' | 'roles' | 'keys' | 'trouble';

export interface GlossTopic {
  id: GlossTopicId;
  title: string;
  /** Short name for the topic chips. */
  chip: string;
  /** Steps in a sequence: kept in order whatever the sort. */
  ordered?: boolean;
  /** Extra words the topic is found by. */
  keywords?: string;
}

export interface GlossEntry {
  topic: GlossTopicId;
  /** What the entry is called: a status label, a term, a key. Searched and sorted on. */
  label: string;
  text: string;
  /** The status or method code, for the badge. */
  code?: string;
}

export const GLOSS_TOPICS: GlossTopic[] = [
  { id: 'flow', title: 'From invoice to Tally', chip: 'Invoice to Tally', ordered: true, keywords: 'steps privacy licence server' },
  {
    id: 'phone',
    title: 'Paper invoices: photograph with a phone',
    chip: 'Phone',
    ordered: true,
    keywords: 'qr camera photo scan paper wifi whatsapp',
  },
  { id: 'doc', title: 'What the labels on an invoice mean', chip: 'Invoice labels', keywords: 'status document' },
  { id: 'field', title: 'What the labels on a value mean', chip: 'Value labels', keywords: 'status field' },
  { id: 'src', title: 'Where a value came from', chip: 'Value source', keywords: 'source method evidence' },
  { id: 'terms', title: 'Terms', chip: 'Terms' },
  { id: 'roles', title: 'Roles', chip: 'Roles', keywords: 'permission access user admin' },
  { id: 'keys', title: 'Useful keys', chip: 'Keys', keywords: 'keyboard shortcut' },
  { id: 'trouble', title: 'When something looks wrong', chip: 'Troubleshooting', keywords: 'problem error fix wrong' },
];

const FLOW: [string, string][] = [
  ['Upload', 'Drop PDFs, scans or phone photos anywhere on the window, or use **Upload**. Each file is checked, then read on this server. One PDF can hold many invoices, each over one or more pages: every invoice gets its own line under Invoices, and Original, Duplicate and Triplicate copies are counted once. Put only one invoice on a page. Divided wrongly? Use **Split / join…** above the page picture.'],
  [
    'Read',
    'The app reads the text layer of digital PDFs and uses local OCR for scans and photos. Every value keeps a note of where on the page it came from.',
  ],
  [
    'Test the numbers',
    'Arithmetic and GST rules are checked. Anything unclear is flagged rather than guessed, and the invoice goes under To check.',
  ],
  ['Check', 'Open the invoice, compare the marked values with the page, correct what is wrong and approve.'],
  [
    'Export',
    'Approved invoices are written into a copy of the TallyPrime import template, checked against its rules, and saved as an Excel file. Click an export to see anything left out.',
  ],
  [
    'Import into Tally',
    'Import the Excel file in TallyPrime yourself, then check the import log and voucher count. The app cannot see Tally, so this step is not verified automatically.',
  ],
];

const PHONE: [string, string][] = [
  [
    'Show the QR code',
    'Under **Upload**, click **Use a phone…**, choose how long the code should work and click **Show QR code**. With two-step sign-in on, enter the current code from your authenticator app first.',
  ],
  [
    'Photograph each page',
    'Scan it with a phone on the office Wi-Fi. No app is needed. Photograph each page; the phone says if a photo is too dark, too far away or blurred, and offers a retake.',
  ],
  ['Send the invoice', 'Tap **Send invoice** after the last page of each invoice. It appears here and is read like any upload.'],
  [
    'Photos already on the phone',
    'Photos already on the phone (from WhatsApp, say) can be chosen several at once: as the pages of one invoice, or as one invoice each.',
  ],
];

const DOC_STATUSES: [DocumentStatus, string][] = [
  ['queued', 'Waiting to be read.'],
  ['processing', 'Being read now.'],
  ['auto_ready', 'Every key value was read clearly and nothing was flagged. These can be approved together; a quick look is still wise.'],
  ['needs_review', 'Some values are doubtful or there are warnings. Check them before approving.'],
  ['blocked', 'There are errors (for example totals that do not add up or a wrong GSTIN). It cannot be approved until they are fixed.'],
  ['approved', 'Checked by a person and ready for the next Tally export.'],
  ['exported', 'In a file for Tally.'],
  ['duplicate', 'Set aside as a copy of another invoice; it is not exported.'],
  ['excluded', 'Not an accounting voucher (a delivery challan, a quotation, a blank page …); it is not exported.'],
  ['rejected', 'Set aside by a person; it is not exported.'],
  [
    'password_required',
    'The PDF is password-protected. Open it, click Enter its password… and type it. The password is kept encrypted on the server so the pages can be shown.',
  ],
  ['unsupported', 'Not a file type the app can read, or it is damaged.'],
  ['failed', 'Reading failed. Open it and click Read it again; if that fails too, check that the file opens normally.'],
];

const FIELD_STATUSES: [FieldStatus, string][] = [
  ['ok', 'Read clearly and consistent with the rest of the invoice.'],
  ['uncertain', 'Read, but not with enough confidence. Confirm it against the page (Enter) or correct it.'],
  ['missing', 'Not found on the invoice. Fill it in if the invoice has it.'],
  ['invalid', 'Found but fails a check (for example a GSTIN check digit or an impossible date).'],
  ['conflict', 'The invoice shows different values in different places (for example the QR code and the printed text).'],
  ['corrected', 'Changed by a person. The original reading is kept as evidence.'],
];

const METHODS: [Method, string][] = [
  ['pdf_text', 'Taken from the text layer of a digital PDF.'],
  ['ocr', 'Read from the image by the local OCR engine.'],
  [
    'qr',
    'Taken from the e-invoice QR code, which is signed by the invoice registration portal. The app decodes it; it does not check the signature with the government.',
  ],
  ['derived', 'Calculated from other fields (for example the state from the GSTIN).'],
  ['learned', 'Filled from an earlier correction for the same supplier. What the page says is still shown.'],
  ['config', 'From the company’s settings.'],
  ['user', 'Typed by a person.'],
];

const TERMS: [string, string][] = [
  ['Upload', 'The files sent together, for example “Purchase bills April” (called a batch before). Its … menu adds files, pauses, stops, renames or deletes it.'],
  ['Evidence', 'Where a value came from: the page, the position on the page and the text that was read. Click a value to see it marked on the page.'],
  ['Voucher type', 'Purchase, sales, debit note or credit note, decided from the company’s point of view using its GSTIN.'],
  ['Place of supply', 'The state where the supply is taxed. Same state as the supplier: CGST + SGST. Different state: IGST.'],
  [
    'Masters',
    'Ledgers, stock items and units that must already exist in Tally before vouchers referring to them can be imported. Click an export to see the ones it needs.',
  ],
  [
    'Tally files',
    'Two JSON files exported from the client’s TallyPrime and read in the company form. Masters: its ledgers, parties, stock items and units. Transactions: its vouchers, which show how it books and which bills are in Tally already. Every file read adds to what is known, and names changed in Tally are followed. A ledger created in Tally later can be added by name in the same step.',
  ],
  [
    'Masters file',
    'Comes with an export when its bills use names Tally does not have. It creates those ledgers, units, godowns and stock items. Import it before the vouchers.',
  ],
  [
    'Learned rule',
    'A correction remembered for one supplier GSTIN, for example a party name or an item’s HSN code. It can be switched off: Companies, the company, What the app has learned.',
  ],
  [
    'Read-only mode',
    'When the licence has lapsed past its grace period you can still view invoices, export what is already approved, take backups, manage users and delete, but not upload, correct or approve.',
  ],
];

const ROLES: [string, string][] = [
  ['User', 'The daily work: upload, check, approve, export to Tally, and add or change client companies.'],
  [
    'Firm Admin',
    'Everything a User can do, plus users, licence, settings, backups, the audit log and deleting invoices, uploads and companies.',
  ],
  ['Who sees what', 'A Firm Admin sees every company. A User sees only the companies they are ticked for.'],
];

const KEYS: [string, string][] = [
  ['Ctrl + K', 'Search invoices, go to any screen or run an action'],
  ['Alt + ←', 'Back to the previous screen (or the mouse’s back button)'],
  ['N', 'Next value that needs a look'],
  ['Enter', 'Accept the value (confirms a doubtful one)'],
  ['A', 'Approve'],
  ['J / K', 'Next / previous invoice'],
  ['?', 'All shortcuts while checking an invoice'],
  ['/', 'Search in the list of invoices'],
];

const TROUBLE: [string, string][] = [
  ['Many doubtful values on a scan', 'rescan at 300 dpi, flat and straight, in good light. Phone photos work, but scans read better.'],
  ['Wrong voucher type', 'check the company’s GSTIN under Companies; the type is decided from its point of view.'],
  [
    'A line is wrong or missing',
    'under Line items, use × to remove a line that is not an item (a sub-total or a note read as one); it is kept under “Removed lines” and can be restored. Use “Add line” to type in a line the reader missed. Added lines are marked + and are checked like the others.',
  ],
  [
    'Tally refuses the import',
    'import the export’s masters file first and create anything else the export lists (click it), then import again. It also lists anything left out.',
  ],
  [
    '“Service not reachable”',
    'the Invoice Parser service on the server is not running. Ask your Firm Admin to start it.',
  ],
];

const plain = (topic: GlossTopicId, rows: [string, string][]): GlossEntry[] =>
  rows.map(([label, text]) => ({ topic, label, text }));
const coded = <C extends string>(topic: GlossTopicId, rows: [C, string][], labels: Record<C, string>): GlossEntry[] =>
  rows.map(([code, text]) => ({ topic, label: labels[code] ?? code, text, code }));

/** Every entry, in the order the guide gives them. */
export const GLOSSARY: GlossEntry[] = [
  ...plain('flow', FLOW),
  ...plain('phone', PHONE),
  ...coded('doc', DOC_STATUSES, DOC_STATUS_LABEL),
  ...coded('field', FIELD_STATUSES, STATUS_LABEL),
  ...coded('src', METHODS, METHOD_LABEL),
  ...plain('terms', TERMS),
  ...plain('roles', ROLES),
  ...plain('keys', KEYS),
  ...plain('trouble', TROUBLE),
];

export type GlossSort = 'guide' | 'az';
export interface GlossFilter {
  q: string;
  topic: GlossTopicId | 'all';
  sort: GlossSort;
}

export const DEFAULT_GLOSS_FILTER: GlossFilter = { q: '', topic: 'all', sort: 'guide' };

export const GLOSS_SORTS: { value: GlossSort; label: string }[] = [
  { value: 'guide', label: 'As in the guide' },
  { value: 'az', label: 'A to Z' },
];

const TOPIC = new Map(GLOSS_TOPICS.map((t) => [t.id, t]));

/** Every word of the search, in the entry, its code or its topic's title and keywords. */
function found(e: GlossEntry, q: string): boolean {
  if (!q.trim()) return true;
  const t = TOPIC.get(e.topic)!;
  return matches(`${e.label} ${e.text.replaceAll('**', '')} ${e.code ?? ''} ${t.title} ${t.keywords ?? ''}`, q);
}

/** How many entries match the search, in all and in each topic (the chips count within the search). */
export function topicCounts(entries: readonly GlossEntry[], q: string): Record<GlossTopicId | 'all', number> {
  const out = { all: 0 } as Record<GlossTopicId | 'all', number>;
  for (const t of GLOSS_TOPICS) out[t.id] = 0;
  for (const e of entries) {
    if (!found(e, q)) continue;
    out.all += 1;
    out[e.topic] += 1;
  }
  return out;
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });

/** The topics to show, in the guide's order, each with its matching entries; topics with none are left out. */
export function glossGroups(
  entries: readonly GlossEntry[],
  f: GlossFilter,
): { topic: GlossTopic; entries: GlossEntry[] }[] {
  const out: { topic: GlossTopic; entries: GlossEntry[] }[] = [];
  for (const topic of GLOSS_TOPICS) {
    if (f.topic !== 'all' && f.topic !== topic.id) continue;
    const shown = entries.filter((e) => e.topic === topic.id && found(e, f.q));
    if (!shown.length) continue;
    if (f.sort === 'az' && !topic.ordered) shown.sort((a, b) => collator.compare(a.label, b.label));
    out.push({ topic, entries: shown });
  }
  return out;
}

export const isGlossFiltered = (f: GlossFilter): boolean => !!f.q.trim() || f.topic !== 'all';

/** Splits `**bold**` markup into [text, bold] runs. */
export function boldRuns(text: string): [string, boolean][] {
  return text
    .split('**')
    .map((s, i): [string, boolean] => [s, i % 2 === 1])
    .filter(([s]) => s);
}
