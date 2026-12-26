/**
 * Step-by-step "How to …" guides shown under Help and in the command palette (Ctrl + K).
 *
 * Each guide names the screen it starts on, so Help can offer to go there. A guide that needs a permission is shown
 * only to people who have it. Keep them short (at most four steps of one sentence each) and in step with the screens:
 * button names are written as they appear.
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
    title: 'Add a client company',
    summary: 'Its name and GSTIN, then two files from the client’s Tally.',
    perm: 'manage_companies',
    steps: [
      'Open Companies, click New company, and type its name and GSTIN.',
      'In the client’s TallyPrime press Alt+E and export Masters → All Masters, then Transactions, both as JSON.',
      'Click Choose Tally files… and select both. Answer the questions, if any. No files? Click Skip.',
      'Look over How this company books and the ledger names, then click Create company.',
    ],
    tip: 'Empty ledger names use the standard names. Change anything later: click the company.',
    go: { screen: 'companies', label: 'Open Companies' },
    keywords:
      'tally masters transactions vouchers daybook json all masters accounting inventory statutory payroll ledger gstin new company client setup import tds sac reverse charge export currency file',
  },
  {
    id: 'ledger-added-in-tally',
    title: 'A new ledger was created in Tally',
    summary: 'Add it by name. No need to export from Tally again for a ledger or two.',
    perm: 'manage_companies',
    steps: [
      'Open Companies, click the company, then Tally files.',
      'Open “Find a ledger, or add one created in Tally since”, type the name exactly as in Tally and click Add.',
      'For a supplier or customer, add its GSTIN too: its invoices then go to this ledger.',
      'Click Save changes. A typo or wrong group later? Use Edit in the “Added by hand” list.',
    ],
    tip: 'After many changes in Tally, click Read newer files… instead.',
    go: { screen: 'companies', label: 'Open Companies' },
    keywords:
      'new ledger party supplier customer created later add manually by hand edit rename correct typo missing master tally file again update refresh gstin',
  },
  {
    id: 'what-the-app-knows',
    title: 'See what the app knows about a company',
    summary: 'How it books, how many bills in Tally show it, and what was chosen here.',
    perm: 'manage_companies',
    steps: [
      'Open Companies, click a company with Tally files, then What the app has learned.',
      'Each line shows the setting used and the bills behind it, such as 14 of 16 bills. Suppliers are listed below.',
      'Where a setting and the bills in Tally differ, Follow Tally takes Tally’s way.',
      'It also says which months were never read, and when to read newer files.',
    ],
    tip: 'Names changed in Tally are followed when you read its masters again.',
    go: { screen: 'companies', label: 'Open Companies' },
    keywords:
      'memory remember learned habits knowledge supplier usual ledger renamed name changed follow tally evidence bills missing months chosen',
  },
  {
    id: 'upload',
    title: 'Upload invoices',
    summary: 'Send PDFs, scans and photos to be read.',
    perm: 'upload',
    steps: [
      'Choose the client company at the top of the window.',
      'Drag the files anywhere on the window. Or open Upload and click Choose files….',
    ],
    tip: 'Scans read best flat, straight and at 300 dpi.',
    go: { screen: 'batches', label: 'Open Upload' },
    keywords: 'add files pdf scan drop batch upload password',
  },
  {
    id: 'phone',
    title: 'Photograph paper invoices with a phone',
    summary: 'Use a phone on the office Wi-Fi as a scanner. No app needed.',
    perm: 'upload',
    steps: [
      'Open Upload and click Use a phone….',
      'Click Show QR code. Connect the phone to the Wi-Fi named beside the code, then scan it.',
      'Photograph each page, then tap Send invoice.',
      'Click Done when finished.',
    ],
    tip: 'A Firm Admin turns phone capture on first.',
    go: { screen: 'batches', label: 'Open Upload' },
    keywords: 'qr code camera mobile scan paper photo whatsapp',
  },
  {
    id: 'review',
    title: 'Check and correct an invoice',
    summary: 'Check what was read and fix what is wrong.',
    perm: 'review',
    steps: [
      'Open Invoices and click one under To check.',
      'Click Next to check (or press N). Type the right value, or press Enter if it is already right.',
      'The same GST %, HSN or unit on many lines? Type it once, then click the button under the line.',
      'Click Approve (or press A). Not for export? Click Set aside….',
    ],
    tip: 'Press ? for every shortcut.',
    go: { screen: 'queue', label: 'Open Invoices' },
    keywords: 'fill down same rate all lines duplicate reject exclude set aside check correct fix approve field review shortcuts blocked evidence',
  },
  {
    id: 'pages',
    title: 'Split or join the pages of a file',
    summary: 'When two invoices were read as one, or one as two.',
    perm: 'review',
    steps: [
      'Open the invoice and click Split / join… above its page picture.',
      'Two invoices in one? Click Split here where the second begins.',
      'One invoice in two? Click Join with this invoice on the one before or after.',
      'Click Split and read again (or Join and read again). The pages are read afresh.',
    ],
    tip: 'Do this before correcting values: what was typed on those pages is dropped.',
    go: { screen: 'queue', label: 'Open Invoices' },
    keywords: 'multiple invoices one pdf pages merge combine separate divide wrong part several scan',
  },
  {
    id: 'approve-many',
    title: 'Approve many invoices at once',
    summary: 'Those read clearly, with nothing flagged.',
    perm: 'approve',
    steps: ['Open Invoices, then Ready to approve.', 'Click Approve all, or tick some first to approve only those.'],
    go: { screen: 'queue', label: 'Open Invoices' },
    keywords: 'bulk approve auto ready select',
  },
  {
    id: 'export',
    title: 'Send approved invoices to TallyPrime',
    summary: 'Make the Excel file and import it in TallyPrime.',
    perm: 'export',
    steps: [
      'Open Export to Tally, click Make the Excel file… and say how this client’s Tally takes the bills.',
      'Choose where to save it. If Tally lacks some names, a masters file is saved next to it.',
      'In TallyPrime press Alt+O → Masters and import the masters file first, if there is one.',
      'Then Alt+O → Transactions and the vouchers file. Mapping template: Default Template.',
    ],
    tip: 'Check that Tally’s voucher count matches. The import is not verified automatically.',
    go: { screen: 'exports', label: 'Open Export to Tally' },
    keywords: 'tallyprime excel xlsx download import vouchers masters missing date range inventory stock items accounting invoice item invoice amounts only godown voucher type bill by bill tds',
  },
  {
    id: 'import-problem',
    title: 'Tally did not import everything',
    summary: 'Find what Tally needs, without entering a voucher twice.',
    perm: 'export',
    steps: [
      'Open Export to Tally and choose How to import it in the … menu of the export.',
      'Open “If Tally reports a problem” and find what Tally said.',
      'Import the export’s masters file, or create the missing master with exactly the name shown.',
      'Look in Tally’s Day Book before importing again, so that no voucher is entered twice.',
    ],
    go: { screen: 'exports', label: 'Open Export to Tally' },
    keywords: 'error failed missing ledger master import log count voucher type period duplicate twice',
  },
  {
    id: 'delete',
    title: 'Delete an upload, a company or an invoice',
    summary: 'Firm Admin only. Each deletion is kept in the audit log.',
    perm: 'manage_settings',
    steps: [
      'Find it in its list: Upload, Companies or Invoices.',
      'Open the … menu at the end of its row and click Delete….',
      'Give a reason; it is kept in the audit log. For a company, type its name too.',
    ],
    tip: 'An upload’s invoices go with it. To only hide a company, use Archive.',
    go: { screen: 'companies', label: 'Open Companies' },
    keywords: 'remove erase delete batch company client invoice document archive rename',
  },
  {
    id: 'download-again',
    title: 'Download an earlier export again',
    summary: 'Every export is kept.',
    perm: 'export',
    steps: ['Open Export to Tally.', 'Find it under Earlier exports and click Download….'],
    go: { screen: 'exports', label: 'Open Export to Tally' },
    keywords: 'redownload again previous old export file',
  },
  {
    id: 'two-step',
    title: 'Turn on two-step sign-in',
    summary: 'A code from your phone as well as your password.',
    steps: [
      'Click your name at the top right, then My account.',
      'Click Set up two-step sign-in and scan the QR code with an authenticator app.',
      'Enter the 6-digit code. Keep the recovery codes somewhere safe.',
    ],
    go: { screen: 'account', label: 'Open My account' },
    keywords: 'totp 2fa mfa authenticator security code',
  },
  {
    id: 'add-user',
    title: 'Add a user',
    summary: 'Give each person their own sign-in.',
    perm: 'manage_users',
    steps: [
      'Open Settings, then Users, and click New user.',
      'Enter a name, username, role and temporary password. Tick Require two-step sign-in if they must use it.',
      'Choose the companies they work on from the list. They see only those; a Firm Admin sees every company.',
      'Give them the temporary password in person. They choose their own at first sign-in.',
    ],
    tip: 'Someone leaving? Turn their Active switch off; their work stays.',
    go: { screen: 'users', label: 'Open Users' },
    keywords: 'new user staff team role password 2fa totp require mfa companies access active inactive switch off',
  },
  {
    id: 'add-users-sheet',
    title: 'Add several users from Excel',
    summary: 'Fill in a template and create everyone at once.',
    perm: 'manage_users',
    steps: [
      'Open Settings, then Users, click Add several users and download the Excel template.',
      'Fill in one person per row. Copy company names from its Companies sheet, separated by ; (or write All).',
      'Click Choose file… and check every row. Fix any marked row in the file and choose it again.',
      'Click Create, then Copy all to hand out the temporary passwords. They are shown only once.',
    ],
    tip: 'Leave Temporary password empty and the app makes a strong one.',
    go: { screen: 'users', label: 'Open Users' },
    keywords: 'bulk import many users csv excel spreadsheet template upload team staff several',
  },
  {
    id: 'share-company',
    title: 'Let two people work on one company',
    summary: 'Choose who sees a company; they share its invoices without clashing.',
    perm: 'manage_users',
    steps: [
      'Open Companies, click the company and open Who works on it.',
      'Tick each person who works on it, then click Save changes.',
      'While checking, Next opens an invoice nobody else has open, so two people never check the same one.',
    ],
    tip: 'Everyone else sees only the companies they are ticked for.',
    go: { screen: 'companies', label: 'Open Companies' },
    keywords: 'share colleague team access permission who sees assign people restrict privacy together same company',
  },
  {
    id: 'backup',
    title: 'Back up the data',
    summary: 'Keep a copy off the server.',
    perm: 'backup',
    steps: ['Open Settings, then Backups, and click Back up now.', 'Copy the backup folder to encrypted media kept off the server.'],
    tip: 'Backups also run by themselves every 24 hours.',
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

export const GUIDE_SCREEN_LABEL: Record<GuideScreen, string> = {
  batches: 'Upload',
  queue: 'Invoices',
  exports: 'Export to Tally',
  companies: 'Companies',
  users: 'Users',
  backups: 'Backups',
  account: 'My account',
};

export type GuideSort = 'usual' | 'az';
export interface GuideFilter {
  q: string;
  /** '' every screen. */
  screen: GuideScreen | '';
  sort: GuideSort;
}

export const DEFAULT_GUIDE_FILTER: GuideFilter = { q: '', screen: '', sort: 'usual' };

export const GUIDE_SORTS: { value: GuideSort; label: string }[] = [
  { value: 'usual', label: 'Usual order' },
  { value: 'az', label: 'A to Z' },
];

/** The screens the guides start on, in the order of the menu, with how many guides match the search. */
export function guideScreens(guides: readonly Guide[]): [GuideScreen, number][] {
  const n = new Map<GuideScreen, number>();
  for (const g of guides) if (g.go) n.set(g.go.screen, (n.get(g.go.screen) ?? 0) + 1);
  return (Object.keys(GUIDE_SCREEN_LABEL) as GuideScreen[]).filter((s) => n.has(s)).map((s) => [s, n.get(s)!]);
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });

/** The guides this person can use that match the search and screen, in the chosen order. */
export function filterGuides(f: GuideFilter, can: (p: Permission) => boolean): Guide[] {
  const shown = findGuides(f.q, can).filter((g) => !f.screen || g.go?.screen === f.screen);
  return f.sort === 'az' ? shown.sort((a, b) => collator.compare(a.title, b.title)) : shown;
}

export const isGuideFiltered = (f: GuideFilter): boolean => !!f.q.trim() || !!f.screen;
