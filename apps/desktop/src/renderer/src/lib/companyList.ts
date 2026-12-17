/** Finding companies in the company list: search, filters, setup counts and sorting (pure, unit-tested). */
import type { Company } from '@invoice-parser/shared-types';
import { matches } from './access';
import { ledgerCount } from './companySteps';

/** How far a company's Tally setup is, as the Tally setup column shows it. */
export type SetupState = 'tally' | 'filled' | 'partial' | 'standard';
export type SetupFilter = 'all' | SetupState;
export type CompanySortColumn = 'name' | 'state' | 'setup' | 'people';
export interface CompanySort {
  by: CompanySortColumn;
  desc: boolean;
}

export interface CompanyFilter {
  q: string;
  setup: SetupFilter;
  /** '' every state; otherwise a two-digit GST state code ({@link stateOf}). */
  state: string;
  /** Firm Admins only. '' anyone; 'admins' companies only Firm Admins work on; otherwise a user id. */
  person: string;
  sort: CompanySort;
}

export const ONLY_ADMINS = 'admins';
/** Companies with no state code and no GSTIN to read one from. */
export const NO_STATE = 'none';
export const DEFAULT_COMPANY_FILTER: CompanyFilter = {
  q: '',
  setup: 'all',
  state: '',
  person: '',
  sort: { by: 'name', desc: false },
};

export const SETUP_FILTERS: { value: SetupFilter; label: string; title?: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'tally', label: 'From Tally file', title: 'The client’s Tally masters were read' },
  { value: 'filled', label: 'All names filled in' },
  { value: 'partial', label: 'Some names filled in' },
  { value: 'standard', label: 'Standard names', title: 'Nothing filled in yet: the standard ledger names are used' },
];

export const COMPANY_SORTS: { value: string; label: string; sort: CompanySort; adminOnly?: boolean }[] = [
  { value: 'name', label: 'Name (A–Z)', sort: { by: 'name', desc: false } },
  { value: '-name', label: 'Name (Z–A)', sort: { by: 'name', desc: true } },
  { value: 'state', label: 'State', sort: { by: 'state', desc: false } },
  { value: 'setup', label: 'Tally setup (least done first)', sort: { by: 'setup', desc: false } },
  { value: '-setup', label: 'Tally setup (most done first)', sort: { by: 'setup', desc: true } },
  { value: 'people', label: 'People (fewest first)', sort: { by: 'people', desc: false }, adminOnly: true },
  { value: '-people', label: 'People (most first)', sort: { by: 'people', desc: true }, adminOnly: true },
];

export const companySortValue = (s: CompanySort): string => `${s.desc ? '-' : ''}${s.by}`;
export function companySortFrom(value: string): CompanySort {
  const desc = value.startsWith('-');
  const by = (desc ? value.slice(1) : value) as CompanySortColumn;
  return ['name', 'state', 'setup', 'people'].includes(by) ? { by, desc } : DEFAULT_COMPANY_FILTER.sort;
}

/** GST state codes and names (the same list as the billing engine's). */
export const GST_STATES: Readonly<Record<string, string>> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '96': 'Other Country',
  '97': 'Other Territory',
};

/** The company's state: its state code, or else the first two digits of its first GSTIN. */
export function stateOf(c: Pick<Company, 'state_code' | 'gstins'>): string | null {
  if (c.state_code) return c.state_code;
  const g = c.gstins.find((x) => /^\d{2}/.test(x));
  return g ? g.slice(0, 2) : null;
}

/** "27 Maharashtra", or the bare code when it is not a GST state code. */
export const stateLabel = (code: string): string => (GST_STATES[code] ? `${code} ${GST_STATES[code]}` : code);

export function setupOf(c: Pick<Company, 'tally_masters' | 'ledger_mapping'>): SetupState {
  if (c.tally_masters) return 'tally';
  const n = ledgerCount(c.ledger_mapping);
  if (n.set === n.total) return 'filled';
  return n.set ? 'partial' : 'standard';
}

const SETUP_RANK: Record<SetupState, number> = { standard: 0, partial: 1, filled: 2, tally: 3 };

/** The states in the list, for the State dropdown: in code order, with "No state" last when some have none. */
export function statesIn(companies: readonly Company[]): string[] {
  const codes = new Set<string>();
  let none = false;
  for (const c of companies) {
    const s = stateOf(c);
    if (s) codes.add(s);
    else none = true;
  }
  return [...[...codes].sort(), ...(none ? [NO_STATE] : [])];
}

/** Search, state and person (not setup: the setup chips count within these). */
function matchesRest(c: Company, f: CompanyFilter): boolean {
  if (f.q.trim() && !matches([c.name, ...c.aliases, ...c.gstins, ...c.pans].join(' '), f.q)) return false;
  if (f.state && (stateOf(c) ?? NO_STATE) !== f.state) return false;
  if (f.person === ONLY_ADMINS) return !(c.people ?? []).length;
  if (f.person) return (c.people ?? []).includes(f.person);
  return true;
}

/** How many companies each setup chip would show, with the other filters applied. */
export function setupCounts(companies: readonly Company[], f: CompanyFilter): Record<SetupFilter, number> {
  const rest = companies.filter((c) => matchesRest(c, f));
  const out = {} as Record<SetupFilter, number>;
  for (const s of SETUP_FILTERS) out[s.value] = rest.filter((c) => s.value === 'all' || setupOf(c) === s.value).length;
  return out;
}

const collator = new Intl.Collator('en-IN', { sensitivity: 'base', numeric: true });

function compare(a: Company, b: Company, by: CompanySortColumn): number {
  switch (by) {
    case 'name':
      return collator.compare(a.name, b.name);
    case 'state': {
      // companies without a state go after the rest
      const x = stateOf(a);
      const y = stateOf(b);
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      return collator.compare(x, y);
    }
    case 'setup':
      return SETUP_RANK[setupOf(a)] - SETUP_RANK[setupOf(b)];
    case 'people':
      return (a.people ?? []).length - (b.people ?? []).length;
  }
}

/** The companies to show, in order. Ties keep name order, so the list never jumps about. */
export function filterCompanies(companies: readonly Company[], f: CompanyFilter): Company[] {
  const shown = companies.filter((c) => matchesRest(c, f) && (f.setup === 'all' || setupOf(c) === f.setup));
  const dir = f.sort.desc ? -1 : 1;
  return shown.sort((a, b) => dir * compare(a, b, f.sort.by) || compare(a, b, 'name') || a.id.localeCompare(b.id));
}

export const isCompanyFiltered = (f: CompanyFilter): boolean =>
  !!f.q.trim() || f.setup !== 'all' || f.state !== '' || f.person !== '';

/** Clicking a column heading: the same column turns the order round, another starts in its natural order. */
export function toggleCompanySort(current: CompanySort, by: CompanySortColumn): CompanySort {
  return current.by === by ? { by, desc: !current.desc } : { by, desc: false };
}

/**
 * Whether a freshly loaded company list differs from the one shown: a company added, removed, renamed or changed
 * (its version) by anyone. The list is reloaded often (window focus, the switcher, a timer), so an unchanged one is
 * not set again.
 */
export function companiesChanged(shown: readonly Company[], fresh: readonly Company[]): boolean {
  if (shown.length !== fresh.length) return true;
  return fresh.some((c, i) => {
    const s = shown[i]!;
    return s.id !== c.id || s.version !== c.version || s.name !== c.name || s.archived !== c.archived;
  });
}
