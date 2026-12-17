import type { AddedMaster } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  addMaster,
  findMasters,
  knownLedgers,
  ledgerNameKnown,
  linkGstin,
  mastersSummary,
  nowInFile,
  replaceMaster,
  unlinkGstin,
  whereKnown,
  type FileNames,
} from './masters';

const FILE: FileNames = { Ledger: ['CGST', 'Purchase @18%', 'Purchase @5%', 'Input CGST @9%'], Unit: ['Nos'] };
const courier: AddedMaster = { kind: 'Ledger', name: 'Courier Charges', under: 'Indirect Expenses', gstin: null };

describe('masters added by hand', () => {
  it('adds a ledger, and refuses one the Tally file or the list already has', () => {
    const r = addMaster([], { kind: 'Ledger', name: '  Courier Charges ', under: 'Indirect Expenses' }, FILE);
    expect(r).toEqual({ ok: true, list: [courier], entry: courier });
    expect(addMaster([courier], { kind: 'Ledger', name: 'courier charges' }, FILE)).toEqual({
      ok: false,
      error: '“courier charges” is already in the list.',
    });
    const inFile = addMaster([], { kind: 'Ledger', name: 'cgst' }, FILE);
    expect(inFile.ok).toBe(false);
    expect(!inFile.ok && inFile.error).toContain('already in the client’s Tally file');
    // a unit of the same name as a ledger is another master
    expect(addMaster([courier], { kind: 'Unit', name: 'Courier Charges' }, FILE).ok).toBe(true);
    expect(addMaster([], { kind: 'Ledger', name: '   ' }, FILE).ok).toBe(false);
  });

  it('checks a GSTIN, and keeps it only on a ledger', () => {
    const bad = addMaster([], { kind: 'Ledger', name: 'Sharma Traders', gstin: '27AAKFS4821M1Z0' }, FILE);
    expect(!bad.ok && bad.error).toContain('the last character should be Q');
    const ok = addMaster([], { kind: 'Ledger', name: 'Sharma Traders', under: 'Sundry Creditors', gstin: '27aakfs 4821m1zq' }, FILE);
    expect(ok.ok && ok.entry.gstin).toBe('27AAKFS4821M1ZQ');
    const unit = addMaster([], { kind: 'Unit', name: 'Box', under: 'Sundry Creditors', gstin: '27AAKFS4821M1ZQ' }, FILE);
    expect(unit.ok && unit.entry).toEqual({ kind: 'Unit', name: 'Box', under: null, gstin: null });
  });

  it('edits an entry in place, checked like a new one except against itself', () => {
    const saved: AddedMaster = { ...courier, added_at: '2026-12-17T06:46:29+00:00' };
    const patel: AddedMaster = { kind: 'Ledger', name: 'Patel Hardware', under: 'Sundry Creditors', gstin: null };
    const list = [saved, patel];
    // only the case of its own name changes: not a clash with itself
    const same = replaceMaster(list, saved, { kind: 'Ledger', name: 'COURIER CHARGES', under: 'Indirect Expenses' }, FILE);
    expect(same.ok && same.list.map((m) => m.name)).toEqual(['COURIER CHARGES', 'Patel Hardware']);
    expect(same.ok && same.entry.added_at).toBe(saved.added_at); // keeps when it was first added
    const gst = replaceMaster(list, patel, { kind: 'Ledger', name: 'Patel Hardware', under: 'Sundry Creditors', gstin: '27AAKFS4821M1ZQ' }, FILE);
    expect(gst.ok && gst.list[1]).toEqual({ ...patel, gstin: '27AAKFS4821M1ZQ' });
    expect(replaceMaster(list, saved, { kind: 'Ledger', name: 'patel hardware' }, FILE)).toEqual({
      ok: false,
      error: '“patel hardware” is already in the list.',
    });
    const inFile = replaceMaster(list, saved, { kind: 'Ledger', name: 'CGST' }, FILE);
    expect(!inFile.ok && inFile.error).toContain('already in the client’s Tally file');
    expect(replaceMaster([patel], saved, { kind: 'Ledger', name: 'X' }, FILE).ok).toBe(false);
  });

  it('knows where a name comes from, and which ones a new file takes over', () => {
    expect(whereKnown('Ledger', 'purchase @18%', FILE, [courier])).toBe('file');
    expect(whereKnown('Ledger', 'COURIER CHARGES', FILE, [courier])).toBe('added');
    expect(whereKnown('Unit', 'Courier Charges', FILE, [courier])).toBeNull();
    expect(nowInFile([courier], { Ledger: ['courier charges'] })).toEqual([courier]);
    expect(knownLedgers(FILE, [courier])).toContain('Courier Charges');
  });

  it('checks a typed ledger name, or a {rate} pattern against the known ledgers', () => {
    const known = knownLedgers(FILE, [courier]);
    expect(ledgerNameKnown('courier charges', known)).toBe(true);
    expect(ledgerNameKnown('Freight Inward', known)).toBe(false);
    expect(ledgerNameKnown('Purchase @{rate}%', known)).toBe(true);
    expect(ledgerNameKnown('Input CGST @{half}%', known)).toBe(true);
    expect(ledgerNameKnown('Sales @{rate}%', known)).toBe(false);
    expect(ledgerNameKnown('Purchase (x) @{rate}%', known)).toBe(false); // brackets are text, not a pattern
    expect(ledgerNameKnown('', known)).toBe(true);
  });

  it('finds names by every word typed, A to Z, with a limit', () => {
    const r = findMasters('purchase', FILE, [courier]);
    expect(r.found.map((m) => m.name)).toEqual(['Purchase @18%', 'Purchase @5%']);
    expect(findMasters('char cour', FILE, [courier]).found).toEqual([{ kind: 'Ledger', name: 'Courier Charges', from: 'added' }]);
    expect(findMasters('c', FILE, [courier], 1)).toEqual({ found: [expect.objectContaining({ name: 'CGST' })], more: 4 });
    expect(findMasters('  ', FILE, [])).toEqual({ found: [], more: 0 });
  });

  it('links a party ledger to its GSTIN, never replacing another link', () => {
    const m = { party_ledger_by_gstin: { '27AAKFS4821M1ZQ': 'Sharma Traders (Pune)' } };
    expect(linkGstin({}, '27AAKFS4821M1ZQ', 'Sharma Traders')).toEqual({
      ok: true,
      mapping: { party_ledger_by_gstin: { '27AAKFS4821M1ZQ': 'Sharma Traders' } },
    });
    const clash = linkGstin(m, '27AAKFS4821M1ZQ', 'Sharma Traders');
    expect(!clash.ok && clash.error).toContain('already goes to the ledger “Sharma Traders (Pune)”');
    expect(unlinkGstin(m, '27AAKFS4821M1ZQ', 'Sharma Traders (Pune)')).toEqual({ party_ledger_by_gstin: {} });
    expect(unlinkGstin(m, '27AAKFS4821M1ZQ', 'Someone Else')).toBe(m);
  });

  it('sums up what is known', () => {
    expect(mastersSummary({ ledgers: 78, stock_items: 11 }, [courier])).toBe(
      '78 ledgers and 11 stock items from the Tally file; 1 added by hand',
    );
    expect(mastersSummary(null, [])).toBe('');
  });
});
