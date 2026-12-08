/** What every signed-in person is told about the licence (pure; unit-tested). */
import type { License } from '@invoice-parser/shared-types';
import { formatDate, parseTimestamp } from './format';

/** Payment is shown as due this many days before the licence period ends. */
export const RENEWAL_NOTICE_DAYS = 15;

export interface LicenceNotice {
  tone: 'warning' | 'error';
  text: string;
}

type Status = Pick<License, 'state' | 'read_only' | 'message' | 'valid_until' | 'grace_until'>;

/**
 * The banner for this licence, or null when there is nothing to say. Staff are told who can fix it; the Firm Admin
 * gets a button to the Licence page instead (added by the caller).
 */
export function licenceNotice(l: Status | null, isAdmin: boolean, now: Date = new Date()): LicenceNotice | null {
  if (!l) return null;
  const who = isAdmin ? '' : ' Ask your Firm Admin to renew it.';
  if (l.read_only) {
    const why = (l.message || `the licence is ${l.state.replace(/_/g, ' ')}`).replace(/\.\s*$/, '');
    return { tone: 'error', text: `Read-only: ${why}. You can view data but not change it.${isAdmin ? '' : ' Ask your Firm Admin.'}` };
  }
  if (l.state === 'grace') {
    return {
      tone: 'warning',
      text: `Payment is overdue. The app keeps working until ${formatDate(l.grace_until)}, then becomes read-only.${who}`,
    };
  }
  if (l.state === 'active' && l.valid_until) {
    const end = parseTimestamp(l.valid_until);
    if (end) {
      const days = Math.ceil((end.getTime() - now.getTime()) / 86_400_000);
      if (days >= 0 && days <= RENEWAL_NOTICE_DAYS) {
        const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
        return {
          tone: 'warning',
          text: `Payment is due: the subscription ends ${when}, on ${formatDate(l.valid_until)}.${who}`,
        };
      }
    }
  }
  return null;
}
