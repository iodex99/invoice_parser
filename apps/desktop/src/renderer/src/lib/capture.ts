/** Phone capture: types from the API and the wording the dialog uses. */

export interface CaptureConfig {
  enabled: boolean;
  problem: string | null;
  encrypted_transport: boolean;
  idle_minutes: number;
  max_minutes: number;
  max_pages: number;
  /** How long a code can be made to work for, in minutes; the server's limit is the last. */
  minute_choices: number[];
  default_minutes: number;
  /** Two-step sign-in is on: a fresh code from the authenticator is asked for before the QR code is shown. */
  code_required: boolean;
}

/** The Wi-Fi the phone should join: the one the server's phone capture address is on, when Windows says. */
export interface CaptureNetwork {
  wifi_name: string | null;
}

/** The first step on the phone, split so the Wi-Fi name can be shown in bold. */
export function wifiStep(n: CaptureNetwork | null): { before: string; name: string | null; after: string } {
  const name = n?.wifi_name?.trim() || null;
  if (!name) return { before: 'Connect the phone to the office Wi-Fi.', name: null, after: '' };
  return { before: 'Connect the phone to the Wi-Fi ', name, after: ', the network this server is on.' };
}

/** "15 minutes", "1 hour", "1 hour 30 minutes". */
export function minutesLabel(m: number): string {
  const h = Math.floor(m / 60);
  const rest = m % 60;
  const hours = h ? `${h} hour${h === 1 ? '' : 's'}` : '';
  const mins = rest || !h ? `${rest} minute${rest === 1 ? '' : 's'}` : '';
  return [hours, mins].filter(Boolean).join(' ');
}

export type CaptureStatus = 'open' | 'closed' | 'expired' | 'locked';

export interface CaptureInvoice {
  id: string;
  name: string;
  status: string;
  created_at: string | null;
}

export interface CaptureSessionView {
  id: string;
  status: CaptureStatus;
  closed_reason: string | null;
  company_id: string;
  batch_id: string;
  created_at: string | null;
  ends_at: string | null;
  phone_connected: boolean;
  pending_pages: number;
  pending_problems: string[];
  invoices: CaptureInvoice[];
  url?: string;
  qr?: string | null;
}

const ENDED: Record<string, string> = {
  idle: 'The code was not used for a while, so it stopped working.',
  time_limit: 'The code reached its time limit.',
  replaced: 'A newer code replaced this one.',
  closed_on_computer: 'The code was closed on this computer.',
  access_removed: 'The code was closed because you no longer work on this company.',
  closed_on_phone: 'The phone finished and closed the code.',
  failed_requests: 'The code was locked after several requests that did not come from the phone it was shown to.',
  key_unavailable: 'The code can no longer be used on this server.',
};

export function endedReason(s: Pick<CaptureSessionView, 'status' | 'closed_reason'>): string {
  return (s.closed_reason && ENDED[s.closed_reason]) || 'This code is no longer active.';
}

/** "9:41 left", from the server's end time; the desktop runs on the server, so the clocks agree. */
export function countdown(endsAt: string | null, now: number): string | null {
  if (!endsAt) return null;
  const left = Math.max(0, Math.floor((Date.parse(endsAt) - now) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`;
}

export function phoneStatus(s: CaptureSessionView): { tone: 'ok' | 'info' | 'warn' | 'muted'; text: string } {
  if (s.status !== 'open') return { tone: 'muted', text: 'Code ended' };
  if (!s.phone_connected) return { tone: 'info', text: 'Waiting for the phone…' };
  if (s.pending_pages > 0)
    return {
      tone: 'warn',
      text: `Phone connected · ${s.pending_pages} photo${s.pending_pages === 1 ? '' : 's'} not sent yet`,
    };
  return { tone: 'ok', text: 'Phone connected' };
}
