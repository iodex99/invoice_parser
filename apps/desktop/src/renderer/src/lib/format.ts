/**
 * Indian number and date formats. Amounts are handled as decimal strings (the API sends Decimal as strings),
 * so no binary floating point is involved in what an accountant reads.
 */

const DECIMAL = /^(-)?(\d*)(?:\.(\d*))?$/;

/** Group an integer digit string the Indian way: 12,34,567. */
export function groupIndian(digits: string): string {
  const d = digits.replace(/^0+(?=\d)/, '');
  if (d.length <= 3) return d;
  const last3 = d.slice(-3);
  let rest = d.slice(0, -3);
  const parts: string[] = [];
  while (rest.length > 2) {
    parts.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) parts.unshift(rest);
  return `${parts.join(',')},${last3}`;
}

/** Normalise "12,34,567.80", "₹ 1,000", "Rs. 500/-" to a plain decimal string ("1234567.80"); null if not a number. */
export function parseIndianNumber(input: string | number | null | undefined): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') return Number.isFinite(input) ? plainNumber(input) : null;
  let s = input.trim();
  if (!s) return null;
  // a sign may come before the currency ("-₹500.00" is how formatINR prints a negative amount)
  s = s.replace(/[−–]/g, '-').replace(/^(-?)\s*(₹|rs\.?|inr)\s*/i, '$1').replace(/\/-$/, '').replace(/[,\s]/g, '');
  const m = DECIMAL.exec(s);
  if (!m || (!m[2] && !m[3])) return null;
  return s.startsWith('.') ? `0${s}` : s.replace(/^-\./, '-0.');
}

/** A number as plain decimal digits: String(1e21) is "1e+21", which is not a decimal string. */
function plainNumber(n: number): string {
  const s = String(n);
  return /e/i.test(s) ? n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 }) : s;
}

/** Round a decimal string half away from zero to `decimals` places and group the integer part. */
export function formatIndian(value: string | number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return '';
  const norm = parseIndianNumber(value);
  if (norm === null) return String(value);
  const m = DECIMAL.exec(norm);
  if (!m) return String(value);
  const negative = m[1] === '-';
  const intPart = m[2] || '0';
  const frac = m[3] ?? '';
  const scaledDigits = intPart + frac.padEnd(decimals + 1, '0').slice(0, decimals + 1);
  const rounded = (BigInt(scaledDigits) + 5n) / 10n; // half away from zero on the magnitude
  let digits = rounded.toString().padStart(decimals + 1, '0');
  const outInt = digits.slice(0, digits.length - decimals) || '0';
  const outFrac = decimals > 0 ? digits.slice(digits.length - decimals) : '';
  digits = groupIndian(outInt);
  const isZero = rounded === 0n;
  const sign = negative && !isZero ? '-' : '';
  return decimals > 0 ? `${sign}${digits}.${outFrac}` : `${sign}${digits}`;
}

/** ₹12,34,567.89 (or an em dash for no value). */
export function formatINR(value: string | number | null | undefined): string {
  const s = formatIndian(value, 2);
  if (!s) return '—';
  if (!/^-?[\d,]+\.\d+$/.test(s)) return s;
  return s.startsWith('-') ? `-₹${s.slice(1)}` : `₹${s}`;
}

/** Whole counts: 1,23,456 */
export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return formatIndian(Math.trunc(n), 0);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** "2024-04-01" or an ISO timestamp -> "01-04-2024". Date-only strings are not shifted by time zone. */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (m) return parseUserDate(iso) ? `${m[3]}-${m[2]}-${m[1]}` : iso; // "2024-02-30" is shown as it came, not as a date
  const d = parseTimestamp(iso);
  if (!d) return iso;
  return `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()}`;
}

/** Server timestamps without an offset are UTC (SQLite drops the zone). */
export function parseTimestamp(iso: string): Date | null {
  const withZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "01-04-2024 14:05" in local time. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return formatDate(iso);
  const d = parseTimestamp(iso);
  if (!d) return iso;
  return `${formatDate(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Accept DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY, DD-MM-YY or ISO YYYY-MM-DD; return ISO or null if not a real date. */
export function parseUserDate(input: string | null | undefined): string | null {
  const s = (input ?? '').trim();
  if (!s) return null;
  let y: number, mo: number, d: number;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) {
    [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else {
    m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s);
    if (!m) return null;
    [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (m[3]!.length === 2) y += 2000;
  }
  if (mo < 1 || mo > 12 || d < 1 || y < 1900 || y > 2200) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad2(mo)}-${pad2(d)}`;
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** Engine confidence 0..1 -> "87%"; not a calibrated probability, shown as a hint only. */
export function formatConfidence(c: number | null | undefined): string {
  if (c === null || c === undefined || !Number.isFinite(c)) return '';
  return `${Math.round(Math.max(0, Math.min(1, c)) * 100)}%`;
}

export function humanize(code: string | null | undefined): string {
  if (!code) return '';
  const s = code.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
