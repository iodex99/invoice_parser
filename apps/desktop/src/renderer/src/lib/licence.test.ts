import { describe, expect, it } from 'vitest';
import { licenceNotice } from './licence';

const NOW = new Date('2026-12-08T06:00:00Z');
const base = { message: null, grace_until: null };

describe('licence notice', () => {
  it('says nothing while the licence has time left', () => {
    expect(licenceNotice({ ...base, state: 'active', read_only: false, valid_until: '2027-03-31T00:00:00Z' }, false, NOW)).toBeNull();
    expect(licenceNotice(null, false, NOW)).toBeNull();
  });

  it('tells everyone when payment is due, and staff who can renew', () => {
    const l = { ...base, state: 'active' as const, read_only: false, valid_until: '2026-12-18T06:00:00Z' };
    expect(licenceNotice(l, false, NOW)).toEqual({
      tone: 'warning',
      text: 'Payment is due: the subscription ends in 10 days, on 18-12-2026. Ask your Firm Admin to renew it.',
    });
    expect(licenceNotice(l, true, NOW)?.text).toBe('Payment is due: the subscription ends in 10 days, on 18-12-2026.');
  });

  it('warns when payment is overdue', () => {
    const l = { ...base, state: 'grace' as const, read_only: false, valid_until: '2026-12-01', grace_until: '2026-12-16' };
    expect(licenceNotice(l, false, NOW)?.text).toBe(
      'Payment is overdue. The app keeps working until 16-12-2026, then becomes read-only. Ask your Firm Admin to renew it.',
    );
  });

  it('explains read-only', () => {
    const l = { ...base, state: 'expired' as const, read_only: true, valid_until: '2026-10-01', message: 'The licence has expired.' };
    expect(licenceNotice(l, true, NOW)).toEqual({
      tone: 'error',
      text: 'Read-only: The licence has expired. You can view data but not change it.',
    });
  });
});
