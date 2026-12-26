/** Safe file names for the export save dialog (pure; unit-tested). */

function basename(p: string): string {
  const parts = p.split('/');
  return parts[parts.length - 1] ?? '';
}

function extname(p: string): string {
  const i = p.lastIndexOf('.');
  return i > 0 ? p.slice(i) : '';
}

/** The kinds of file an export download can be: one Excel workbook, or a zip package from before. */
const EXPORT_EXTENSIONS = ['.xlsx', '.zip'];

/**
 * `attachment; filename="Tally_X.xlsx"` (or RFC 5987 filename*) -> a safe file name for the save dialog. It always
 * ends in .xlsx or .zip: a name with any other ending gets the fallback's.
 */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  let name = fallback;
  if (header) {
    const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
    const plain = /filename\s*=\s*"?([^";]+)"?/.exec(header);
    try {
      name = star?.[1] ? decodeURIComponent(star[1]) : (plain?.[1] ?? fallback);
    } catch {
      name = plain?.[1] ?? fallback;
    }
  }
  name = basename(name.replace(/\\/g, '/')).replace(/[<>:"/\\|?*]/g, '_');
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\x00-\x1f]/g, '_').trim();
  if (!name || name.startsWith('.')) name = fallback;
  const own = extname(name).toLowerCase();
  const ext = EXPORT_EXTENSIONS.includes(own) ? own : extname(fallback).toLowerCase() || '.xlsx';
  const stem = own === ext ? name.slice(0, -ext.length) : name;
  return `${stem.slice(0, 116)}${ext}`;
}

/** `name`, or "name (2)", "name (3)" … when that is taken: for a file saved next to one the person named. */
export async function freeName(name: string, taken: (n: string) => Promise<boolean>): Promise<string> {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; i < 100; i++) {
    const n = i === 1 ? name : `${stem} (${i})${ext}`;
    if (!(await taken(n))) return n;
  }
  throw new Error('no free file name');
}
