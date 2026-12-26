/**
 * Typing a value once for many lines (pure, unit-tested): a GST rate, HSN code or unit typed on one line can be put on
 * the other lines that have none. Only a person's click does it, only empty cells are filled, and what is filled in
 * is saved as their correction, like anything typed.
 */
import type { LineItem } from '@invoice-parser/shared-types';
import { effectiveValue, fromEditText, kindOf, toEditText } from './fields';

export const FILLABLE = { gst_rate: 'GST %', hsn_sac: 'HSN/SAC', uom: 'unit' } as const;
type FillKey = keyof typeof FILLABLE;

/** At most this many lines at once: one save takes 200 changes. The offer stays for the rest. */
export const FILL_MAX = 150;

export interface FillOffer {
  /** What the column is called, and the value as typed. */
  column: string;
  text: string;
  /** Empty cells on lines with the same description, and on every line. */
  same: string[];
  empty: string[];
}

const plain = (v: unknown): string =>
  String(v ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

export function fillOffer(
  lines: readonly { item: LineItem; i: number }[],
  path: string | null,
  drafts: Readonly<Record<string, string>>,
): FillOffer | null {
  const m = /^items\.(\d+)\.(\w+)$/.exec(path ?? '');
  if (!m || !(m[2]! in FILLABLE)) return null;
  const key = m[2] as FillKey;
  const at = Number(m[1]);
  const shown = (l: { item: LineItem; i: number }): string => {
    const p = `items.${l.i}.${key}`;
    return (drafts[p] ?? toEditText(effectiveValue(l.item[key]), kindOf(p))).trim();
  };
  const own = lines.find((l) => l.i === at);
  const text = own ? shown(own) : '';
  if (!own || !text || !fromEditText(text, kindOf(path!)).ok) return null;
  const name = (l: { item: LineItem; i: number }): string =>
    plain(drafts[`items.${l.i}.description`] ?? effectiveValue(l.item.description));
  const empty = lines.filter((l) => l.i !== at && !shown(l));
  if (!empty.length) return null;
  const mine = name(own);
  const toPath = (l: { i: number }): string => `items.${l.i}.${key}`;
  return {
    column: FILLABLE[key],
    text,
    same: mine ? empty.filter((l) => name(l) === mine).map(toPath).slice(0, FILL_MAX) : [],
    empty: empty.map(toPath).slice(0, FILL_MAX),
  };
}
