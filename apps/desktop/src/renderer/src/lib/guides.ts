/**
 * Step-by-step "How to …" guides shown under Help and in the command palette (Ctrl + K).
 *
 * Each guide names the screen it starts on, so Help can offer to go there. A guide that needs a permission is shown
 * only to people who have it. Keep the wording in step with the screens: button names are quoted as they appear.
 */
import type { Permission } from '@invoice-parser/shared-types';

export type GuideScreen = 'companies' | 'batches' | 'queue' | 'exports' | 'users' | 'account' | 'backups';

export interface Guide {
  id: string;
  title: string;
  /** One line: what this gets done. */
  summary: string;
  steps: string[];
  tip?: string;
  perm?: Permission;
  go?: { screen: GuideScreen; label: string };
  keywords: string;
}

export const GUIDES: Guide[] = [
  {
    id: 'company-from-tally',
    title: 'Set up a client company from TallyPrime',
    summary: 'Fill the GSTIN, state, PAN and every Tally ledger name from the client’s own Tally data.',
    perm: 'manage_companies',
    steps: [
      'In the client’s TallyPrime, open the company and go to Export → Masters.',
      'Under Type of Master choose All Masters, set the file format to JSON and export. All Masters holds everything the other choices (All Accounting, Inventory, Payroll and Statutory Masters) hold, plus the company’s GST registration, so it is the only file you need.',
      'Here, open Companies and click New company (or Edit on an existing one). The company is set up in five short steps with a progress bar; the first, From TallyPrime, is optional. Click Choose masters files… and select the file. If you exported the parts instead, select them all at once; the app reads them together and shows what each file added.',
      'The steps fill the GSTIN, state, PAN, sales and purchase ledgers, GST ledgers, round-off, voucher types, units and each party’s ledger. Read the notes it shows: where Tally has two possible ledgers, you choose. Ledger names come in folded groups; open a group only to check or change it.',
      'If Tally has TDS set up on expense ledgers, tick Deduct TDS on purchase bills in the Options step to post TDS in those purchase vouchers (rounded to the rupee). Bills under the threshold or with an unclear rate are left for review without TDS.',
      'Type the company name, then go to Review: it lists each step with anything left to look at. Click Create company.',
    ],
    tip: 'The app also keeps each stock item’s GST rate (set on the item or its stock group) and flags an invoice line whose rate differs, for you to check. Service bills go to the expense ledger that has the same SAC in Tally. Bills from a party kept in dollars or another currency are left out of the export; enter those in Tally. Read the masters again after new ledgers, items or rates are set up in Tally.',
    go: { screen: 'companies', label: 'Open Companies' },
    keywords: 'tally masters json all masters accounting inventory statutory payroll ledger gstin new company client setup import tds sac reverse charge export currency steps wizard progress',
  },
  {
    id: 'upload',
    title: 'Upload invoices',
    summary: 'Send PDFs, scans and photos to be read.',
    perm: 'upload',
    steps: [
      'Choose the client company at the top of the window.',
      'Open Batches & upload.',
      'Drag the files onto the page, or click Choose files…. They go into the open batch, or into a new one. To keep work apart, type a name under “Or start a new batch” first, such as “Purchase bills April”.',
      'Each file is checked and read on this server. Files it cannot take are listed with the reason.',
    ],
    tip: 'Scans read best at 300 dpi, flat and straight. A password-protected PDF waits until you enter its password with Retry.',
    go: { screen: 'batches', label: 'Open Batches & upload' },
    keywords: 'add files pdf scan drop batch upload',
  },
  {
    id: 'phone',
    title: 'Photograph paper invoices with a phone',
    summary: 'Use a phone on the office Wi-Fi as a scanner; no app needed.',
    perm: 'upload',
    steps: [
      'In Batches & upload, click Photograph with phone….',
      'Choose how long the QR code should keep working. If two-step sign-in is on for your account, enter the current code from your authenticator app.',
      'Click Show QR code and scan it with a phone on the office Wi-Fi.',
      'Photograph each page of an invoice, then tap Send invoice. The phone asks for a retake if a photo is too dark, too far away or blurred.',
      'Invoices appear in the window as they arrive and are read straight away. Click Done when finished; that also stops the code.',
    ],
    tip: 'A code works for one phone only. Lay the page flat and avoid shadows and reflections. A Firm Admin has to turn phone capture on first.',
    go: { screen: 'batches', label: 'Open Batches & upload' },
    keywords: 'qr code camera mobile scan paper photo whatsapp',
  },
  {
    id: 'review',
    title: 'Review and correct an invoice',
    summary: 'Check what was read against the page and fix what is wrong.',
    perm: 'review',
    steps: [
      'Open the Document queue and pick a document marked Needs review or Blocked.',
      'Fields that need a look are highlighted. Press N to jump to the next one; click a field to see where on the page it was read.',
      'If the value is right, press Enter to accept it. If not, type the correct value; the original reading is kept as evidence.',
      'Fix any errors listed at the top (for example totals that do not add up), then press A to approve.',
    ],
    tip: 'Press ? while reviewing for every shortcut, and J / K for the next or previous document.',
    go: { screen: 'queue', label: 'Open the Document queue' },
    keywords: 'check correct fix approve field review shortcuts',
  },
  {
    id: 'approve-many',
    title: 'Approve many invoices at once',
    summary: 'Approve auto-ready documents together.',
    perm: 'approve',
    steps: [
      'Open the Document queue and filter by Auto-ready.',
      'Tick the documents to approve, or tick the header to select the page.',
      'Click Approve selected. Anything that changed meanwhile, or is not auto-ready, is skipped and listed.',
    ],
    tip: 'Auto-ready means every key field was read clearly and nothing was flagged. A quick look is still wise.',
    go: { screen: 'queue', label: 'Open the Document queue' },
    keywords: 'bulk approve auto ready select',
  },
  {
    id: 'export',
    title: 'Send approved invoices to TallyPrime',
    summary: 'Make the Excel file and import it in TallyPrime.',
    perm: 'export',
    steps: [
      'Open Tally exports. Optionally enter an invoice date range; leave it empty for everything approved and not yet exported.',
      'Click Export approved invoices, then Download Excel… on the new row and save the file.',
      'Open Details on the row. It starts with a short checklist (masters in Tally, invoices left out, warnings); create any masters it lists as missing in the client’s TallyPrime company first, in the order shown.',
      'In TallyPrime: Import → Transactions (Vouchers), choose the file, mapping template Default.',
      'Check TallyPrime’s import log and voucher count. The app cannot see Tally, so this step is not verified automatically.',
    ],
    go: { screen: 'exports', label: 'Open Tally exports' },
    keywords: 'tallyprime excel xlsx download import vouchers masters missing',
  },
  {
    id: 'download-again',
    title: 'Download an earlier export again',
    summary: 'Every export is kept and can be downloaded again.',
    perm: 'export',
    steps: [
      'Open Tally exports and find the row under Downloads; the time it was made is shown.',
      'Click Download Excel…. The file is the same as the first time.',
    ],
    go: { screen: 'exports', label: 'Open Tally exports' },
    keywords: 'redownload again previous old export file',
  },
  {
    id: 'two-step',
    title: 'Turn on two-step sign-in',
    summary: 'Ask for a code from your phone as well as your password.',
    steps: [
      'Click your name at the top right and open My account.',
      'Under Two-step sign-in, click Set up two-step sign-in.',
      'Scan the QR code with an authenticator app (Google Authenticator, Microsoft Authenticator, …) and enter the 6-digit code it shows.',
      'Save the recovery codes shown on paper or in the firm’s password manager. Each works once if you lose your phone.',
    ],
    tip: 'With two-step sign-in on, the phone-capture QR code is also shown only after a fresh code.',
    go: { screen: 'account', label: 'Open My account' },
    keywords: 'totp 2fa mfa authenticator security code',
  },
  {
    id: 'add-user',
    title: 'Add a user and decide on two-step sign-in',
    summary: 'Give each person their own sign-in, and require two-step sign-in where you want it.',
    perm: 'manage_users',
    steps: [
      'Open Users and click New user.',
      'Enter the username, full name, role and a temporary password. Tick “Require two-step sign-in” if this person must use it.',
      'Tell them the temporary password in person. They choose their own at first sign-in, and set up two-step sign-in then if it is required.',
      'To change it later, use the Required tick in the Two-step column of the user list. A person for whom it is required cannot turn it off.',
    ],
    tip: 'If someone loses their phone and recovery codes, use Reset two-step…. Where it is required, they are asked to set it up again.',
    go: { screen: 'users', label: 'Open Users' },
    keywords: 'new user staff team role password 2fa totp require mfa',
  },
  {
    id: 'backup',
    title: 'Back up the data',
    summary: 'Keep a copy of everything off the server.',
    perm: 'backup',
    steps: [
      'Open Backups and click Back up now. Automatic backups also run every 24 hours.',
      'Copy the backup folder to encrypted media kept away from the server.',
    ],
    go: { screen: 'backups', label: 'Open Backups' },
    keywords: 'backup restore copy safety',
  },
];

/** The guides this person can use, in order, matching every word of the query (title, summary, steps, keywords). */
export function findGuides(query: string, can: (p: Permission) => boolean): Guide[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return GUIDES.filter((g) => {
    if (g.perm && !can(g.perm)) return false;
    const text = [g.title, g.summary, g.keywords, ...g.steps].join(' ').toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
