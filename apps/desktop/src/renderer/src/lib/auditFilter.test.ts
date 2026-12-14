import { describe, expect, it } from 'vitest';
import { DEFAULT_AUDIT_FILTER, auditQuery, isAuditFiltered, type AuditFilter } from './auditFilter';

// 15 Dec 2026, 00:30 in India (still 14 Dec in UTC)
const now = new Date('2026-12-14T19:00:00Z');
const f = (over: Partial<AuditFilter>): AuditFilter => ({ ...DEFAULT_AUDIT_FILTER, ...over });

describe('audit filter', () => {
  it('asks for everything, newest first, by default', () => {
    expect(auditQuery(DEFAULT_AUDIT_FILTER, now)).toEqual({ query: { order: 'newest' } });
    expect(isAuditFiltered(DEFAULT_AUDIT_FILTER)).toBe(false);
  });

  it('passes the area, person, search and order', () => {
    expect(auditQuery(f({ area: 'auth.', user: 'ravi', q: '  annapurna  ', order: 'oldest' }), now)).toEqual({
      query: { action: 'auth.', user: 'ravi', q: 'annapurna', order: 'oldest' },
    });
    expect(isAuditFiltered(f({ order: 'oldest' }))).toBe(false);
    expect(isAuditFiltered(f({ user: 'ravi' }))).toBe(true);
  });

  it('counts days in India, today included', () => {
    expect(auditQuery(f({ period: 'today' }), now)).toEqual({
      query: { order: 'newest', date_from: '2026-12-15', date_to: '2026-12-15' },
    });
    expect(auditQuery(f({ period: '7' }), now)).toEqual({ query: { order: 'newest', date_from: '2026-12-09' } });
    expect(auditQuery(f({ period: '30' }), now)).toEqual({ query: { order: 'newest', date_from: '2026-11-16' } });
  });

  it('reads chosen dates as DD-MM-YYYY and checks them', () => {
    expect(auditQuery(f({ period: 'dates', from: '01-12-2026', to: '10-12-2026' }), now)).toEqual({
      query: { order: 'newest', date_from: '2026-12-01', date_to: '2026-12-10' },
    });
    expect(auditQuery(f({ period: 'dates', to: '10-12-2026' }), now)).toEqual({
      query: { order: 'newest', date_to: '2026-12-10' },
    });
    expect(auditQuery(f({ period: 'dates', from: '31-02-2026' }), now)).toEqual({ error: 'Enter dates as DD-MM-YYYY.' });
    expect(auditQuery(f({ period: 'dates', from: '10-12-2026', to: '01-12-2026' }), now)).toEqual({
      error: 'The "from" date is after the "to" date.',
    });
    expect(isAuditFiltered(f({ period: 'dates' }))).toBe(false);
    expect(isAuditFiltered(f({ period: 'dates', from: '01-12-2026' }))).toBe(true);
  });
});
