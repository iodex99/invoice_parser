/** Safe file names for the export save dialog (pure; unit-tested). */

function basename(p: string): string {
  const parts = p.split('/');
  return parts[parts.length - 1] ?? '';
}

function extname(p: string): string {
  const i = p.lastIndexOf('.');
  return i > 0 ? p.slice(i) : '';
}

/** `attachment; filename="Tally_X.zip"` (or RFC 5987 filename*) -> a safe file name for the save dialog. */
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
  const stem = extname(name).toLowerCase() === '.zip' ? name.slice(0, -4) : name;
  return `${stem.slice(0, 116)}.zip`;
}
