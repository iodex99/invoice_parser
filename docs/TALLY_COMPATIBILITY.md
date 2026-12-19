# Tally compatibility

## Verification levels used in this product

| Level | Meaning |
|---|---|
| **Structural** | The generated workbook keeps the supplied template's sheets, header row, header text, column order and Read Me sheet; every appended header exists in the template's Read Me field list; mandatory columns are populated; every voucher balances. Checked automatically on every export and in CI (`tests/integration/test_export_*`). |
| **Layout-conformant** | The row layout (voucher boundaries, ledger rows, item rows, Dr/Cr column, change mode values) matches TallyPrime's official sample files with data. |
| **End-to-end verified** | A generated workbook was imported into a licensed TallyPrime installation and the resulting vouchers were checked against the source invoices. |

## Current status

| Export | Structural | Layout-conformant | End-to-end verified |
|---|---|---|---|
| Sales, with inventory (`Item Invoice`) | Yes | Yes (matches *Sales Voucher in Default Template with GST…* sample) | **No** |
| Sales, without inventory (`Accounting Invoice`) | Yes | Yes (*Vouchers in Default Template*; change mode value from TallyHelp text) | **No** |
| Purchase, with / without inventory | Yes | Mirrors sales with Dr/Cr reversed, `Reference No.`/`Reference Date` for supplier invoice | **No** |
| Credit Note / Debit Note | Yes | By analogy with sales/purchase; original-invoice columns from Read Me | **No** |
| Bill allocations | Yes | Yes (*Sales Voucher with bill allocations* sample) | **No** |
| Inventory, Order, Payroll templates | Catalogued only | — | — |

**No end-to-end TallyPrime import has been performed.** This development environment has no TallyPrime installation or licence. The application says this in the export screen: "Structurally validated against your Tally template. Import a small batch into a test company first."

## TallyPrime versions

- TallyHelp does not state which release introduced import from the sample Excel files. The supplied templates were last modified 2026-05-04; their Read Me lists fields for India and GCC/African/SE-Asian VAT regimes, which matches the current TallyPrime 7.x documentation (TallyHelp notes "applicable only for TallyPrime 7.0 & later" for currency symbol handling).
- Recommended: TallyPrime 7.0 or later. Excel import is not available in Tally.ERP 9.

## How to verify end-to-end (for Off Manual QA or a pilot firm)

1. Create a test company in TallyPrime with GST enabled and import the export's masters file (*New masters…*) into it, or create the ledgers it lists.
2. Generate an export from the synthetic corpus (`tests/synthetic-invoices/`) for that company.
3. In TallyPrime: *Import* → *Transactions* → *Vouchers*, choose the generated `.xlsx`, set "Behaviour of Import when exceptions exist" to *Record Exceptions and Import*.
4. Compare the Day Book and GST reports with `golden-results/`.
5. Record the TallyPrime version, release and results in the table above.

## Known risks until end-to-end verification

- Header `Change Mode ` contains a trailing space in the supplied template; we keep it exactly. If a future template drops the space, the registry check fails rather than writing to the wrong column.
- Item line discounts are written as a net rate; `Discount Amount` was not taken by TallyPrime in the field report below.
- Tally may recompute GST if "GST Rate Details" on the stock item/ledger differ from the invoice. We post tax amounts explicitly on duty ledgers, as the official samples do.
- Voucher numbering: where a voucher type numbers automatically, TallyPrime replaces the file's numbers with its own. Set Method of Voucher Numbering to Manual to keep them. The masters reader notes which voucher types number automatically.
- TallyPrime in Educational mode accepts vouchers dated only on the 1st, 2nd and 31st of a month; others are rejected on import.
- TDS details (`TDS - Nature of Payments`, `TDS Bill Allocations - …`) are written from the Read Me field list and have not yet been checked in an import.

## Field report (December 2026)

A user imported an export of 16 synthetic vouchers into TallyPrime (Educational mode) and reported:

- As exported (date, type and number on each voucher's first row only; purchases without a number; no godown), Tally read 6 vouchers, each stitched from rows of several, and held them as exceptions. None of the 16 reached the books.
- With the date, type and number on every row, a number on each purchase, the godown *Main Location* on each stock line, and every date moved to the 31st (for Educational mode), all 16 imported and the totals matched the file.
- The line `Discount Amount` was ignored (Disc % empty); the party in a credit note's `Original Invoice No.` must exist in the company.

The exporter now writes the first three of those changes. Its new output has not itself been imported; the end-to-end column above stays **No** until it is.
