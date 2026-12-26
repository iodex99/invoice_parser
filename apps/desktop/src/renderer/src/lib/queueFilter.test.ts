import { describe, expect, it } from 'vitest';
import {
  INVOICE_PERIODS,
  invoiceRange,
  isQueueFiltered,
  parseQueueSort,
  queueSortValue,
  toggleQueueSort,
  ariaQueueSort,
  queueFiltersOn,
  otherParty,
} from './queueFilter';

// 15 Dec 2026, 00:30 in India (still 14 Dec in UTC)
const dec = new Date('2026-12-14T19:00:00Z');
// 10 Feb 2027 in India: the last quarter of FY 2026-27
const feb = new Date('2027-02-10T06:00:00Z');
// 5 Apr 2027: the first month of FY 2027-28
const apr = new Date('2027-04-05T06:00:00Z');

const range = (p: Parameters<typeof invoiceRange>[0], now: Date, from = '', to = ''): unknown => invoiceRange(p, from, to, now);

describe('queue invoice period', () => {
  it('counts months, quarters and financial years in India', () => {
    expect(range('any', dec)).toEqual({ range: {} });
    expect(range('this_month', dec)).toEqual({ range: { date_from: '2026-12-01', date_to: '2026-12-31' } });
    expect(range('last_month', dec)).toEqual({ range: { date_from: '2026-11-01', date_to: '2026-11-30' } });
    expect(range('this_quarter', dec)).toEqual({ range: { date_from: '2026-10-01', date_to: '2026-12-31' } });
    expect(range('last_quarter', dec)).toEqual({ range: { date_from: '2026-07-01', date_to: '2026-09-30' } });
    expect(range('this_fy', dec)).toEqual({ range: { date_from: '2026-04-01', date_to: '2027-03-31' } });
    expect(range('last_fy', dec)).toEqual({ range: { date_from: '2025-04-01', date_to: '2026-03-31' } });
  });

  it('crosses the calendar year where it should', () => {
    expect(range('this_quarter', feb)).toEqual({ range: { date_from: '2027-01-01', date_to: '2027-03-31' } });
    expect(range('last_quarter', feb)).toEqual({ range: { date_from: '2026-10-01', date_to: '2026-12-31' } });
    expect(range('this_fy', feb)).toEqual({ range: { date_from: '2026-04-01', date_to: '2027-03-31' } });
    expect(range('last_month', new Date('2027-01-10T06:00:00Z'))).toEqual({
      range: { date_from: '2026-12-01', date_to: '2026-12-31' },
    });
    expect(range('this_fy', apr)).toEqual({ range: { date_from: '2027-04-01', date_to: '2028-03-31' } });
    expect(range('last_quarter', apr)).toEqual({ range: { date_from: '2027-01-01', date_to: '2027-03-31' } });
    expect(range('last_month', new Date('2027-03-10T06:00:00Z'))).toEqual({
      range: { date_from: '2027-02-01', date_to: '2027-02-28' },
    });
  });

  it('reads chosen dates and checks them', () => {
    expect(range('dates', dec, '01-04-2026', '30-09-2026')).toEqual({
      range: { date_from: '2026-04-01', date_to: '2026-09-30' },
    });
    expect(range('dates', dec, '', '30-09-2026')).toEqual({ range: { date_to: '2026-09-30' } });
    expect(range('dates', dec, '31-13-2026')).toEqual({ error: 'Enter dates as DD-MM-YYYY.' });
    expect(range('dates', dec, '30-09-2026', '01-04-2026')).toEqual({ error: 'The "from" date is after the "to" date.' });
    expect(INVOICE_PERIODS.map((p) => p.value)).toContain('dates');
  });
});

describe('queue sort and filters', () => {
  it('reads any column and order, else oldest upload first', () => {
    expect(parseQueueSort('name-desc')).toEqual({ sort: 'name', order: 'desc' });
    expect(parseQueueSort('total-sideways')).toEqual({ sort: 'created', order: 'asc' });
    expect(parseQueueSort(undefined)).toEqual({ sort: 'created', order: 'asc' });
    expect(queueSortValue({ sort: 'total', order: 'desc' })).toBe('total-desc');
  });

  it('turns a heading round, and starts dates and totals newest or highest', () => {
    const s = parseQueueSort('created-asc');
    expect(toggleQueueSort(s, 'created')).toEqual({ sort: 'created', order: 'desc' });
    expect(toggleQueueSort(s, 'total')).toEqual({ sort: 'total', order: 'desc' });
    expect(toggleQueueSort(s, 'name')).toEqual({ sort: 'name', order: 'asc' });
    expect(ariaQueueSort(s, 'created')).toBe('ascending');
    expect(ariaQueueSort(s, 'name')).toBe('none');
  });

  it('knows when something besides the status narrows the list', () => {
    expect(isQueueFiltered({})).toBe(false);
    expect(isQueueFiltered({ period: 'any' })).toBe(false);
    expect(isQueueFiltered({ period: 'dates' })).toBe(false);
    expect(isQueueFiltered({ period: 'dates', from: '01-04-2026' })).toBe(true);
    expect(isQueueFiltered({ period: 'this_month' })).toBe(true);
    expect(isQueueFiltered({ type: ['sales'] })).toBe(true);
    expect(isQueueFiltered({ dup: true })).toBe(true);
    expect(isQueueFiltered({ batchId: 'b1' })).toBe(true);
    expect(isQueueFiltered({ q: '  ' })).toBe(false);
    expect(queueFiltersOn({ q: 'abc', period: 'last_fy', dup: true })).toEqual(['search', 'invoice date', 'possible duplicates']);
  });
});

describe('whose invoice it is', () => {
  const d = { supplier: 'Acme Traders', buyer: 'Bharat Steel Pvt. Ltd.', category: null };
  it('is the side that is not the client company, however its name is punctuated', () => {
    expect(otherParty(d, 'BHARAT STEEL PVT LTD')).toBe('Acme Traders');
    expect(otherParty(d, 'Acme Traders')).toBe('Bharat Steel Pvt. Ltd.');
  });
  it('goes by the type when neither name is the client, and by what was read when one is missing', () => {
    expect(otherParty({ ...d, category: 'sales' }, 'Other Co')).toBe('Bharat Steel Pvt. Ltd.');
    expect(otherParty({ ...d, category: 'purchase' }, 'Other Co')).toBe('Acme Traders');
    expect(otherParty({ ...d, buyer: null, category: 'sales' }, 'Other Co')).toBe('Acme Traders');
    // the client's own name is never shown as the other party
    expect(otherParty({ ...d, supplier: null }, 'Bharat Steel Pvt Ltd')).toBeNull();
  });
});
