/**
 * Getting an export into TallyPrime, as a short checklist built from the export itself (pure, unit-tested): the
 * company to open, the masters to create first, the menu to use and the voucher count Tally should report.
 *
 * Nothing here checks Tally. The last step asks the person to compare Tally's count with the file's.
 */
import type { ExportRecord } from '@invoice-parser/shared-types';
import { masterLabel, orderedKinds } from './exportReadiness';

export interface ImportStep {
  key: 'file' | 'company' | 'masters' | 'import' | 'check';
  title: string;
  detail: string;
  /** Names to create, grouped by kind (as the server keys it), in the order Tally needs them. */
  groups?: { kind: string; label: string; names: string[] }[];
}

const n = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** Vouchers the file holds: the number Tally's import summary should show. */
export function expectedVouchers(e: ExportRecord): number {
  return e.summary.workbooks.reduce((total, w) => total + w.vouchers, 0);
}

export function missingGroups(e: ExportRecord): { kind: string; label: string; names: string[] }[] {
  const missing = e.summary.masters_missing ?? {};
  return orderedKinds(missing)
    .filter((k) => missing[k]?.length)
    .map((k) => ({ kind: k, label: masterLabel(k), names: missing[k] ?? [] }));
}

/** The missing masters as plain text, to paste into a note or a message to the client. */
export function missingMastersText(e: ExportRecord): string {
  return missingGroups(e)
    .map((g) => `${g.label}:\n${g.names.map((x) => `  ${x}`).join('\n')}`)
    .join('\n\n');
}

export function importSteps(e: ExportRecord, companyName: string): ImportStep[] {
  const s = e.summary;
  const vouchers = expectedVouchers(e);
  const total = Object.values(s.masters ?? {}).reduce((t, names) => t + names.length, 0);
  const groups = missingGroups(e);
  const missing = groups.reduce((t, g) => t + g.names.length, 0);
  const excel = e.file_kind === 'xlsx';
  const steps: ImportStep[] = [
    {
      key: 'file',
      title: 'Have the file on the computer with TallyPrime',
      detail: `If TallyPrime runs on another computer, copy the file there. Import it as downloaded: do not open and save it in Excel first.`,
    },
    {
      key: 'company',
      title: `Open ${companyName} in TallyPrime`,
      detail: 'The client company these invoices belong to. Vouchers go into the company that is open.',
    },
  ];
  if (missing) {
    steps.push({
      key: 'masters',
      title: `Create the ${n(missing, 'missing master')} first`,
      detail:
        'Gateway of Tally → Create, with exactly these names, in this order. Or correct the company’s ledger names here and export again.',
      groups,
    });
  } else if (s.masters_missing == null && total) {
    steps.push({
      key: 'masters',
      title: `Make sure the ${n(total, 'master')} the file uses exist`,
      detail:
        'They were not checked, because the company has no Tally masters file. Details lists them. Add the client’s Tally file to the company (Companies, then the pencil) to have them checked next time.',
    });
  }
  steps.push({
    key: 'import',
    title: 'Import the file',
    detail: excel
      ? 'Gateway of Tally → Import → Transactions. Choose this Excel file, with the mapping template Default.'
      : `Gateway of Tally → Import → Transactions, once for each workbook in the package (${s.workbooks.map((w) => w.name).join(', ')}).`,
  });
  steps.push({
    key: 'check',
    title: `Check that Tally imported ${n(vouchers, 'voucher')}`,
    detail:
      'Tally shows how many vouchers it imported when it finishes. If the number is different, see “If Tally reports a problem”. This app does not check the import for you.',
  });
  return steps;
}

/** What usually goes wrong, and what to do; worded for the person at the TallyPrime screen. */
export const IMPORT_PROBLEMS: { problem: string; fix: string }[] = [
  {
    problem: 'A ledger, party, stock item, unit or voucher type does not exist',
    fix: 'Create it in the client’s company (Gateway of Tally → Create) with exactly the name in Details, or correct the name in the company’s ledger settings here and export again.',
  },
  {
    problem: 'Some vouchers are outside the company’s period',
    fix: 'Check the company’s financial year and its “books beginning from” date in Tally.',
  },
  {
    problem: 'Fewer vouchers than expected',
    fix: 'Fix what Tally names. Before importing again, look in the Day Book for vouchers already imported, so that none is entered twice.',
  },
  {
    problem: 'The same file was imported twice',
    fix: 'Delete the extra vouchers in Tally (Day Book). Each export file needs to be imported only once.',
  },
  {
    problem: 'Tally does not accept the file',
    fix: 'Import the .xlsx file exactly as downloaded, in TallyPrime 4.0 or later (earlier releases cannot import Excel files).',
  },
];

export type ExportStage = 'make' | 'download' | 'import';

/** Which of the three steps (make the file, download it, import it) to point at now. */
export function exportStage(approved: number, latest: ExportRecord | null, downloaded: ReadonlySet<string>): ExportStage {
  if (latest && latest.exported > 0 && !downloaded.has(latest.id)) return 'download';
  if (approved > 0 || !latest) return 'make';
  return 'import';
}
