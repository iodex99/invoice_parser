import { describe, expect, it } from 'vitest';
import { actionLabel, describeDetails } from './audit';

describe('audit entries for people', () => {
  it('names known actions and humanises unknown ones', () => {
    expect(actionLabel('auth.login')).toBe('Signed in');
    expect(actionLabel('document.marked_duplicate')).toBe('Marked as duplicate');
    expect(actionLabel('something.new_thing')).toBe('Something new thing');
  });

  it('describes details without ids or hashes', () => {
    expect(describeDetails({ fields: ['ledger_mapping', 'document.invoice_number'] })).toBe(
      'Changed: Ledger mapping, Document invoice number',
    );
    expect(describeDetails({ approved: 2, skipped: 0, ids: ['a', 'b'] })).toBe('Approved: 2 · Skipped: 0');
    expect(describeDetails({ status: 'needs_review', reason: 'Duplicate scan', file: 1, cached_pages: 2 })).toBe(
      'Status: needs review · Reason: Duplicate scan · File removed: yes · Page images removed: 2',
    );
    expect(describeDetails({ company_id: 'x', sha256: 'y' })).toBe('');
    expect(describeDetails(null)).toBe('');
    expect(describeDetails({ fields: [] })).toBe('');
    expect(describeDetails({ fields: ['gstins', 'pans'], category: null })).toBe('Changed: GSTINs, PANs');
  });
});
