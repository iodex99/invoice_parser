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

1. Create a test company in TallyPrime with GST enabled and the ledgers listed in the export preview (`Missing masters` panel).
2. Generate an export from the synthetic corpus (`tests/synthetic-invoices/`) for that company.
3. In TallyPrime: *Import* → *Transactions* → *Vouchers*, choose the generated `.xlsx`, set "Behaviour of Import when exceptions exist" to *Record Exceptions and Import*.
4. Compare the Day Book and GST reports with `golden-results/`.
5. Record the TallyPrime version, release and results in the table above.

## Known risks until end-to-end verification

- Header `Change Mode ` contains a trailing space in the supplied template; we keep it exactly. If a future template drops the space, the registry check fails rather than writing to the wrong column.
- Item line discounts (`Discount Amount`) need the discount column enabled on the voucher type in TallyPrime; off by default in company settings.
- Tally may recompute GST if "GST Rate Details" on the stock item/ledger differ from the invoice. We post tax amounts explicitly on duty ledgers, as the official samples do.
- Purchase voucher numbering: blank `Voucher Number` relies on automatic numbering in the voucher type.
