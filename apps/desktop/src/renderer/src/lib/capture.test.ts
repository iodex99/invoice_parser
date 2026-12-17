import { describe, expect, it } from 'vitest';
import { countdown, endedReason, minutesLabel, phoneStatus, wifiStep, type CaptureSessionView } from './capture';

const base: CaptureSessionView = {
  id: 's1',
  status: 'open',
  closed_reason: null,
  company_id: 'c1',
  batch_id: 'b1',
  created_at: null,
  ends_at: null,
  phone_connected: false,
  pending_pages: 0,
  pending_problems: [],
  invoices: [],
};

describe('phone capture wording', () => {
  it('counts down to the end of the code', () => {
    const now = Date.parse('2026-12-08T10:00:00Z');
    expect(countdown('2026-12-08T10:09:41Z', now)).toBe('9:41 left');
    expect(countdown('2026-12-08T09:59:00Z', now)).toBe('0:00 left');
    expect(countdown(null, now)).toBeNull();
  });

  it('describes the phone', () => {
    expect(phoneStatus(base).text).toBe('Waiting for the phone…');
    expect(phoneStatus({ ...base, phone_connected: true }).tone).toBe('ok');
    expect(phoneStatus({ ...base, phone_connected: true, pending_pages: 2 }).text).toContain('2 photos not sent yet');
    expect(phoneStatus({ ...base, status: 'expired' }).tone).toBe('muted');
  });

  it('explains why a code ended', () => {
    expect(endedReason({ status: 'expired', closed_reason: 'idle' })).toContain('not used');
    expect(endedReason({ status: 'locked', closed_reason: 'failed_requests' })).toContain('locked');
    expect(endedReason({ status: 'closed', closed_reason: 'something-new' })).toBe('This code is no longer active.');
  });
});

describe('code length', () => {
  it('reads as minutes and hours', () => {
    expect(minutesLabel(1)).toBe('1 minute');
    expect(minutesLabel(15)).toBe('15 minutes');
    expect(minutesLabel(60)).toBe('1 hour');
    expect(minutesLabel(90)).toBe('1 hour 30 minutes');
    expect(minutesLabel(240)).toBe('4 hours');
  });
});

describe('which Wi-Fi the phone joins', () => {
  it('names the Wi-Fi the server is on', () => {
    const w = wifiStep({ wifi_name: 'Sharma & Co Office' });
    expect(w.name).toBe('Sharma & Co Office');
    expect(`${w.before}${w.name}${w.after}`).toBe(
      'Connect the phone to the Wi-Fi Sharma & Co Office, the network this server is on.',
    );
  });

  it('keeps the general wording when the name is not known', () => {
    for (const n of [null, { wifi_name: null }, { wifi_name: '  ' }]) {
      expect(wifiStep(n)).toEqual({ before: 'Connect the phone to the office Wi-Fi.', name: null, after: '' });
    }
  });
});
