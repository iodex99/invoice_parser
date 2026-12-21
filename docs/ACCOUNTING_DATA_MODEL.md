# Accounting data model

This document describes how an extracted invoice becomes a Tally voucher. Code:
`packages/invoice-engine/src/invoice_engine/classify.py` (whose books, which voucher type) and
`packages/template-engine/src/tally_templates/vouchers.py` (ledger entries), `writer.py` (workbook rows),
`package.py` (export package). Template facts are in `docs/TALLY_TEMPLATE_ANALYSIS.md`; column-level mapping in
`docs/TALLY_FIELD_MAPPING.md`.

## 1. Layers

| Layer | Object | Holds |
|---|---|---|
| Extraction | `ExtractedInvoice` | What the document says, field by field, with evidence (page, box, method, confidence) and status. Never accounting decisions. |
| Classification | `Classification` | Whose books (supplier or buyer side), the voucher category, the evidence used, and whether a human must confirm. |
| Accounting | `Voucher` | Balanced ledger entries with positive amounts and Dr/Cr, optional stock-item allocations, party details, references, bill allocation. Template-neutral. |
| Template | Workbook rows | The voucher laid out in the supplied TallyPrime *Accounting Vouchers* template. |

All money is `Decimal`. No float touches an amount anywhere in the chain.

## 2. Classification: whose books?

The firm works on one client company at a time (`CompanyProfile`: name, aliases, GSTINs, PANs). The engine
decides whether that company is the document's **supplier** or **buyer** using this evidence, strongest first:

1. **GSTIN exact match** against the company's registrations: confidence 0.99.
2. **PAN match** (characters 3–12 of a GSTIN, or a printed PAN), meaning the same legal entity under another
   registration: confidence 0.90.
3. **Name match** after removing legal suffixes (Pvt Ltd, LLP, Traders...), token-set ratio ≥ 90% and clearly
   better than the other side: confidence 0.75, **always sent for review**.

Weaker evidence never overrides stronger evidence. These cases stop for a human decision instead of guessing:
the company's GSTIN on both sides; the company's PAN on both sides (inter-branch transfer); no evidence at all,
in which case the document probably belongs to another client.

| Document type | Company is supplier | Company is buyer |
|---|---|---|
| Tax invoice / invoice / bill of supply / export invoice | Sales | Purchase |
| Credit note | Credit Note (issued) | Debit Note (supplier's credit note received; configurable per company) |
| Debit note | review: firms record upward revisions differently (suggested: Sales) | review (suggested: Purchase) |
| Proforma, quotation, PO, SO, challan, statement, receipt | excluded: not a voucher | excluded |
| Marked CANCELLED | excluded | excluded |

## 3. Ledger entries

Amounts are positive; the side comes from the table below. "Normal" is the side for a sale. Purchases flip
every side, and notes mirror their parent.

| Role | Sales | Purchase | Credit Note | Debit Note |
|---|---|---|---|---|
| Party (grand total) | Dr | Cr | Cr | Dr |
| Sales / purchase ledger, one per GST rate (taxable value) | Cr | Dr | Dr | Cr |
| Freight / packing / other charges | Cr | Dr | Dr | Cr |
| CGST, SGST/UTGST, IGST, cess (one ledger per rate) | Cr | Dr | Dr | Cr |
| Round-off | whatever side balances the voucher | | | |

Rules:

* **Rate-wise ledgers.** Items are grouped by GST rate, using the printed rate, or one derived from printed line
  tax and snapped to a standard GST rate within ±0.15 points, or, for a line printed without either, its HSN/SAC's
  rate in the bill's own HSN-wise tax summary (used only where that row's taxable value is what the bill's lines
  of that HSN add up to, and the HSN is listed once). Each group gets its own sales/purchase ledger and
  tax ledgers (`Sales @18%`, `Output CGST @9%`...). Inter-state invoices use the interstate ledger names.
* **Printed totals are authoritative.** The printed CGST/SGST/IGST totals are split across rates in proportion
  to each rate's implied tax. Charges are taxed at the highest rate present, and any paisa remainder goes to
  the largest bucket. Item values must add up to the printed taxable total (±0.05), or the voucher is refused.
* **Round-off.** A difference between debits and credits is posted to the round-off ledger only if it is at
  most ₹1.00 and matches the printed (or validated, derived) round-off. Any other difference refuses the voucher.
* **Refusals, never guesses.** No voucher is built when: the type is undecided; the date, total or party name is
  missing; IGST and CGST/SGST are both present; the invoice mixes GST rates without printing which item has
  which rate; item values disagree with the taxable total; the entries do not balance. Review builds the voucher
  the same way, so these refusals (the ones the reader's checks do not already raise) block approval with the
  same reason (`export_refused`) and a bill that is approved can be exported. A bill approved before that is held
  back by the export with its reason; when every chosen bill is held back, no file is made.
* **Inventory.** With "use inventory" on, every item becomes a stock-item allocation under its rate's
  sales/purchase ledger (Item Invoice mode). If any item lacks a description, quantity or rate, the whole
  voucher falls back to Accounting Invoice mode with a warning. Item and non-item ledgers are never mixed.
* **Numbers and references.** Every voucher uses the document number as the Voucher Number, because TallyPrime
  tells imported vouchers apart by date, type and number. Purchases and received notes also put the supplier's
  number and date in Reference No. / Reference Date (plus Supplier's Debit/Credit Note No./Date for received
  notes). Where the voucher type numbers automatically in Tally, Tally replaces the number on import. With
  bill-by-bill on, the party line carries a *New Ref* bill allocation named after the document number.

## 4. Ledger mapping (per company)

`LedgerMapping` holds the client's own Tally ledger names. Templates use `{rate}` (18) and `{half}` (9).
Explicit overrides (`"sales:18": "Local Sales 18%"`; inter-state sales and purchases use `sales_interstate:18` and
`purchase_interstate:18` when an inter-state ledger is set), party ledgers by GSTIN or name, stock-item names by
description, unit aliases (`NOS → Nos`), voucher type names and the narration template are all configurable.
The export lists every voucher type, ledger, stock item and unit it uses under **Masters required**, because Tally
imports vouchers only when those masters already exist with exactly those names.

## 5. Export file

Each export is **one Excel workbook**: a copy of the audited Accounting Vouchers template holding every
exportable voucher (sales, purchase, credit and debit notes, item or accounting mode), values only. Each row
names its voucher type and change mode, so they share one sheet. Its SHA-256 is recorded and checked at every
download; it can be downloaded any number of times.

Excluded documents with reasons, warnings and the masters required are stored with the export and shown under
*Details* in the app, not written into the workbook, so the file stays exactly in the template's layout.
Exports made by earlier versions (ZIP packages) can still be downloaded.

The workbook is re-opened after writing and checked:

* sheets and Read Me are unchanged;
* the supplied headers are unchanged, and only Read-Me-documented columns were appended;
* there are no formulas;
* each voucher has its mandatory fields, real dates and a valid Change Mode;
* Σ Dr = Σ Cr for every voucher.

If any check fails, no file is produced.

## 6. What is not claimed

The workbooks follow TallyPrime's documented template and its official sample files, and pass the structural
checks above. They have **not** been imported into a running TallyPrime in this release. The README inside
every package says so, and asks the firm to import into a test company first.
