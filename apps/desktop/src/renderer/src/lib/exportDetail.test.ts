import { describe, expect, it } from 'vitest';
import { DEFAULT_MASTER_FILTER, filterLeftOut, filterMasters, isMasterFiltered, type MasterFilter } from './exportDetail';

const MASTERS = {
  'Stock item': ['Wired Earphones', 'Corrugated Box 5 Ply'],
  Ledger: ['Sales @ 18%', 'Courier & Postage', 'Galaxy Mobile Distributors'],
  'Voucher type': ['Sales'],
};
const MISSING = { Ledger: ['Courier & Postage'], 'Stock item': ['Wired Earphones'] };
const f = (part: Partial<MasterFilter>): MasterFilter => ({ ...DEFAULT_MASTER_FILTER, ...part });

describe('export details: masters', () => {
  it('keeps the kinds in the order Tally needs them, names as listed', () => {
    expect(filterMasters(MASTERS, MISSING, DEFAULT_MASTER_FILTER)).toEqual([
      ['Voucher type', ['Sales']],
      ['Ledger', ['Sales @ 18%', 'Courier & Postage', 'Galaxy Mobile Distributors']],
      ['Stock item', ['Wired Earphones', 'Corrugated Box 5 Ply']],
    ]);
    expect(isMasterFiltered(DEFAULT_MASTER_FILTER)).toBe(false);
  });

  it('finds names, narrows to a kind or to those not in Tally, and sorts within each kind', () => {
    expect(filterMasters(MASTERS, MISSING, f({ q: 'sales' }))).toEqual([
      ['Voucher type', ['Sales']],
      ['Ledger', ['Sales @ 18%']],
    ]);
    expect(filterMasters(MASTERS, MISSING, f({ kind: 'Ledger', order: 'az' }))).toEqual([
      ['Ledger', ['Courier & Postage', 'Galaxy Mobile Distributors', 'Sales @ 18%']],
    ]);
    expect(filterMasters(MASTERS, MISSING, f({ missingOnly: true }))).toEqual([
      ['Ledger', ['Courier & Postage']],
      ['Stock item', ['Wired Earphones']],
    ]);
    expect(filterMasters(MASTERS, MISSING, f({ q: 'nothing here' }))).toEqual([]);
    expect(isMasterFiltered(f({ missingOnly: true }))).toBe(true);
    expect(isMasterFiltered(f({ order: 'az' }))).toBe(false);
  });
});

describe('export details: left out', () => {
  const list = [
    { document_id: '1', name: 'z_courier.pdf', reasons: ['Not approved'] },
    { document_id: '2', name: 'a_quote.pdf', reasons: ['Excluded: a quotation'] },
    { document_id: '3', name: 'm_usd.pdf', reasons: ['Foreign currency party'] },
  ];

  it('finds by file name or reason, and orders by name or reason', () => {
    expect(filterLeftOut(list, 'quotation', 'listed').map((x) => x.document_id)).toEqual(['2']);
    expect(filterLeftOut(list, 'pdf', 'name').map((x) => x.document_id)).toEqual(['2', '3', '1']);
    expect(filterLeftOut(list, '', 'reason').map((x) => x.document_id)).toEqual(['2', '3', '1']);
    expect(filterLeftOut(list, '', 'listed').map((x) => x.document_id)).toEqual(['1', '2', '3']);
  });
});
