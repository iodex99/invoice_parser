/** What the Licence screen says about the licence term and about updates (pure; unit-tested). */
import type { AuthenticodeStatus, UpdateApplyResult, UpdatesInfo } from '@invoice-parser/shared-types';
import { parseTimestamp } from './format';

const IST = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const IST_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** "31-03-2027": the calendar day in India (Asia/Kolkata), whatever the PC's time zone. */
export function formatDateIST(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = parseTimestamp(iso);
  if (!d) return iso;
  const part = (t: string): string => IST.formatToParts(d).find((p) => p.type === t)?.value ?? '';
  return `${part('day')}-${part('month')}-${part('year')}`;
}

/** "31-03-2027 18:30" in India time. */
export function formatDateTimeIST(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = parseTimestamp(iso);
  if (!d) return iso;
  return `${formatDateIST(iso)} ${IST_TIME.format(d)}`;
}

/** The licence's end date, or "No end date" when it has none. */
export function licenceEndText(validUntil: string | null | undefined, licensed: boolean): string {
  if (!validUntil) return licensed ? 'No end date' : '—';
  return formatDateIST(validUntil);
}

/** "Updates included until 31-03-2027", or null when every update is included. */
export function updatesUntilText(updatesUntil: string | null | undefined): string | null {
  return updatesUntil ? `Updates included until ${formatDateIST(updatesUntil)}` : null;
}

export const AUTHENTICODE_TEXT: Record<AuthenticodeStatus, { text: string; tone: 'success' | 'warning' | 'error' }> = {
  valid: { text: 'Valid publisher signature', tone: 'success' },
  unsigned: { text: 'Not signed by the publisher', tone: 'warning' },
  invalid: { text: 'Signature not valid: do not install; ask Off Manual', tone: 'error' },
  not_checked: { text: 'Not checked (the server is not running Windows)', tone: 'warning' },
};

export function authenticodeText(s: string | null | undefined): { text: string; tone: 'success' | 'warning' | 'error' } | null {
  if (!s) return null;
  return Object.hasOwn(AUTHENTICODE_TEXT, s)
    ? AUTHENTICODE_TEXT[s as AuthenticodeStatus]
    : { text: s, tone: 'warning' };
}

export interface ApplyView {
  tone: 'info' | 'success' | 'error';
  text: string;
  running: boolean;
}

/** The update task's last report, for people. */
export function applyView(r: UpdateApplyResult | null | undefined): ApplyView | null {
  if (!r || !r.status) return null;
  const v = r.version ? `version ${r.version}` : 'the update';
  const msg = r.message ? ` ${r.message.replace(/\s+$/, '')}` : '';
  const when = r.finished_at ? ` on ${formatDateTimeIST(r.finished_at)}` : '';
  if (r.status === 'running') return { tone: 'info', text: `Installing ${v}.${msg}`, running: true };
  if (r.status === 'installed') return { tone: 'success', text: `Installed ${v}${when}.${msg}`, running: false };
  if (r.status === 'failed') return { tone: 'error', text: `Installing ${v} failed${when}.${msg}`, running: false };
  return { tone: 'info', text: `${v}: ${String(r.status)}.${msg}`, running: false };
}

export interface UpdateView {
  /** The newer release found, or null when this server is up to date (or nothing was checked yet). */
  available: string | null;
  /** The licence server will not renew this version until it is updated, or the release says it must be. */
  required: boolean;
  requiredText: string | null;
  /** The release is dated after the licence's updates period. */
  notIncluded: boolean;
  downloaded: boolean;
  /** The Install update button applies (the caller adds the Firm Admin check). */
  canInstall: boolean;
  /** Why the downloaded installer will not be installed (its signature), for people. */
  blockedText: string | null;
  /** The version to go back to, shown only when this server runs a release that was withdrawn (newer than it). */
  rollbackTo: string | null;
  apply: ApplyView | null;
}

/** Numeric dotted-version comparison ("0.10.0" > "0.9.1"); anything after '-' or '+' is ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string): number[] => v.split(/[-+]/)[0]!.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function updateView(info: UpdatesInfo | null | undefined): UpdateView {
  const u = info?.update ?? null;
  const available = u && u.newer && u.version ? u.version : null;
  const apply = applyView(info?.apply);
  const requiredBy = info?.update_required?.min_supported_version ?? null;
  const required = !!info?.update_required || (!!available && !!u?.must_update);
  const requiredText = required
    ? `Required update: this version is no longer supported${requiredBy ? ` (oldest supported: ${requiredBy})` : ''}. ` +
      'Your licence stays valid until it ends; install the update to keep renewing it.'
    : null;
  const notIncluded = !!available && u?.included === false;
  const downloaded = !!available && !!u?.downloaded;
  const blockedText = available && downloaded && info?.install_blocked ? info.install_blocked.message : null;
  const current = info?.current_version ?? null;
  const rollbackTo =
    u?.rollback_to && current && compareVersions(current, u.rollback_to) > 0 ? u.rollback_to : null;
  return {
    available,
    required,
    requiredText,
    notIncluded,
    downloaded,
    canInstall: !!available && !notIncluded && downloaded && !blockedText && !apply?.running,
    blockedText,
    rollbackTo,
    apply,
  };
}

/** A licence file must be small text: the token is one line of base64url (the API takes up to 64 KiB). */
export const MAX_LICENCE_FILE_BYTES = 64 * 1024;

/** The token inside a licence file's text, or an error for the person choosing the file. */
export function licenceFromFileText(text: string): { token: string } | { error: string } {
  const token = text.replace(/^\uFEFF/, '').trim();
  if (!token) return { error: 'The file is empty.' };
  if (!token.startsWith('IPL1.')) return { error: 'This is not an Invoice Parser licence file (.ipl).' };
  if (token.length < 20 || token.length > MAX_LICENCE_FILE_BYTES) return { error: 'This licence file is not valid.' };
  return { token };
}

/** The steps of *Install update*, as the progress bar shows them. */
export const INSTALL_STEPS = ['Checking the update', 'Backing up and installing', 'Restarting Invoice Parser'] as const;

export interface InstallProgress {
  /** Index into INSTALL_STEPS. */
  step: number;
  phase: 'working' | 'installed' | 'failed';
  text: string;
}

/**
 * Where an *Install update* stands, from the update task's report and whether the server answered the last check.
 * `apply` is the report for this attempt only (null until the task has written one). The installer stops the
 * server's services while it works, so an unanswered check during an install means "installing", not an error.
 * Steps are what the task reports; nothing here estimates a percentage.
 */
export function installProgress(
  version: string,
  apply: UpdateApplyResult | null,
  serverAnswered: boolean,
): InstallProgress {
  const mine = apply && apply.version === version ? apply : null;
  if (mine?.status === 'failed') {
    return { step: mine.step === 'installing' ? 1 : 0, phase: 'failed', text: mine.message?.trim() || 'The update was not installed.' };
  }
  if (mine?.status === 'installed') {
    return { step: 2, phase: 'installed', text: `Version ${version} is installed. Restarting Invoice Parser…` };
  }
  if (!serverAnswered) {
    return {
      step: 1,
      phase: 'working',
      text: 'The server is installing the update and restarting its services. It is unavailable for a few minutes.',
    };
  }
  if (mine?.status === 'running' && mine.step === 'installing') {
    return { step: 1, phase: 'working', text: 'Backing up the firm’s data, then installing.' };
  }
  return { step: 0, phase: 'working', text: 'Checking the downloaded file and its signature.' };
}

/** "4 min 05 s" */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`;
}

const RELEASE_VERSION = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]{1,64})?$/;

/**
 * The server's version when it is newer than this app's: the server was updated while the app was open, and the
 * new app is installed next to this one. Null for a development build (its version is not the release's).
 */
export function serverNewerThanApp(app: { version: string; packaged: boolean } | null, serverVersion: unknown): string | null {
  if (!app?.packaged || typeof serverVersion !== 'string' || !RELEASE_VERSION.test(serverVersion)) return null;
  return compareVersions(serverVersion, app.version) > 0 ? serverVersion : null;
}
