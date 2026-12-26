/**
 * An export's details as a short checklist before importing into TallyPrime (pure, unit-tested): what is fine, and
 * the few things to act on first. Long lists (every master the file uses) stay folded away.
 */
import type { ExportSummary } from '@invoice-parser/shared-types';

export type CheckState = 'ok' | 'act' | 'info';

export interface ReadinessCheck {
  key: 'masters' | 'excluded' | 'warnings';
  label: string;
  state: CheckState;
  detail: string;
}

/** Master kinds as the export names them, in the order Tally needs them created. */
export const MASTER_KINDS: { key: string; label: string }[] = [
  { key: 'Voucher type', label: 'Voucher types' },
  { key: 'Ledger', label: 'Ledgers' },
  { key: 'Unit', label: 'Units' },
  { key: 'Godown', label: 'Godowns' },
  { key: 'Stock item', label: 'Stock items' },
];

export function masterLabel(kind: string): string {
  return MASTER_KINDS.find((k) => k.key === kind)?.label ?? kind;
}

/** Kinds in a stable order: the known ones first, then any others as given. */
export function orderedKinds(masters: Record<string, string[]>): string[] {
  const known = MASTER_KINDS.map((k) => k.key).filter((k) => k in masters);
  return [...known, ...Object.keys(masters).filter((k) => !known.includes(k))];
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function readiness(s: ExportSummary): ReadinessCheck[] {
  const total = Object.values(s.masters ?? {}).reduce((n, names) => n + names.length, 0);
  const missing = Object.values(s.masters_missing ?? {}).reduce((n, names) => n + names.length, 0);
  const masters: ReadinessCheck =
    s.masters_missing == null
      ? {
          key: 'masters',
          label: 'Masters in Tally',
          state: 'info',
          detail: `Not checked. Make sure the ${plural(total, 'master')} the file uses exist in Tally, or add the client's Tally files to the company (Companies, the company, Tally files) to have them checked.`,
        }
      : missing
        ? {
            key: 'masters',
            label: 'Masters in Tally',
            state: 'act',
            detail: s.masters_file?.sha256
              ? `${plural(missing, 'master')} of ${total} not in Tally. Import the masters file that comes with this export first.`
              : `${plural(missing, 'master')} of ${total} not in Tally. Create them in the client's company first, or correct the company's ledger settings and export again.`,
          }
        : { key: 'masters', label: 'Masters in Tally', state: 'ok', detail: `All ${total} are in the client's Tally.` };
  const excluded: ReadinessCheck = s.excluded.length
    ? {
        key: 'excluded',
        label: 'Left out of the file',
        state: 'act',
        detail: `${plural(s.excluded.length, 'approved invoice')} could not be written and ${s.excluded.length === 1 ? 'stays' : 'stay'} approved. Fix ${s.excluded.length === 1 ? 'it' : 'them'} and export again, or enter ${s.excluded.length === 1 ? 'it' : 'them'} in Tally by hand.`,
      }
    : { key: 'excluded', label: 'Left out of the file', state: 'ok', detail: 'None: every approved invoice is in the file.' };
  const warnings: ReadinessCheck = s.warnings.length
    ? { key: 'warnings', label: 'Warnings', state: 'act', detail: `${plural(s.warnings.length, 'warning')} to read.` }
    : { key: 'warnings', label: 'Warnings', state: 'ok', detail: 'None.' };
  return [masters, excluded, warnings];
}

/** One line for the export's row: "Ready to import" or how many things to look at first. */
export function readinessHeadline(checks: ReadinessCheck[]): { state: CheckState; text: string } {
  const act = checks.filter((c) => c.state === 'act').length;
  if (act) return { state: 'act', text: `${plural(act, 'thing')} to look at before importing` };
  if (checks.some((c) => c.state === 'info')) return { state: 'info', text: 'Ready to import; masters not checked' };
  return { state: 'ok', text: 'Ready to import' };
}
