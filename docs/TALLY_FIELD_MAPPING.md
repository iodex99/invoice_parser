# Tally field mapping

How the internal invoice model (see `ACCOUNTING_DATA_MODEL.md`) becomes rows of the supplied `AccountingVouchers.xlsx` template. The implementation is `packages/template-engine/src/tally_templates/adapters/accounting.py`; the rules are also recorded in `registry/registry.json`.

Legend for **Source**: **X** extracted from the invoice, **C** company configuration / ledger mapping, **D** derived during validation, **U** user decision.

## Voucher-level columns

`Voucher Date`, `Voucher Type Name` and `Voucher Number` are written on **every row** of a voucher: TallyPrime groups the rows of an import into vouchers by these three columns. A file with them only on each voucher's first row was imported as 6 vouchers made of pieces of 16 (field report, December 2026). Every voucher in a workbook therefore has a number no other voucher of its type has (`voucher_numbers`): a voucher without one gets `<type initials>/<DDMMYY>/<n>`, and a number used twice gets `-2`, `-3` … with a warning. The other voucher-level columns are written on the first row only.

| Template column | Sales | Purchase | Credit Note | Debit Note | Source |
|---|---|---|---|---|---|
| `Voucher Date` | invoice date | invoice date (or posting date if the company sets one) | note date | note date | X |
| `Voucher Type Name` | company's sales voucher type (default `Sales`) | default `Purchase` | default `Credit Note` | default `Debit Note` | C |
| `Voucher Number` | invoice number | supplier invoice number | note number | note number | X |
| `Reference No.` † | PO / buyer reference if any | supplier invoice number | — | supplier credit-note number if any | X |
| `Reference Date` † | — | supplier invoice date | — | — | X |
| `Voucher Narration` † | generated: source file name is *not* written; narration is "Imported by Invoice Parser – <document id>" only if the company enables it | same | same | same | C |
| `GST Registration` † | company's GST registration name in Tally for the matched GSTIN | same | same | same | C |
| `Buyer/Supplier - Bill to/from` † | party ledger name | party ledger name | same | same | C |
| `Buyer/Supplier - Mailing Name` † | buyer legal name | supplier legal name | | | X |
| `Buyer/Supplier - Address` | buyer billing address, one line per row | supplier address | | | X |
| `Buyer/Supplier - Pincode` | buyer pincode | supplier pincode | | | X |
| `Buyer/Supplier - State` † | buyer state | supplier state | | | X / D (from GSTIN state code) |
| `Buyer/Supplier - Country` † | `India` unless export | | | | X |
| `Buyer/Supplier - GST Registration Type` † | `Regular` if GSTIN present, `Unregistered/Consumer` otherwise; `Composition` only from mapping | | | | D / C |
| `Buyer/Supplier - GSTIN/UIN` † | buyer GSTIN | supplier GSTIN | | | X |
| `Buyer/Supplier - Place of Supply` † | place of supply state | place of supply state | | | X / D |
| `Change Mode ` | `Item Invoice` or `Accounting Invoice` | same | same | same | C (company inventory preference) |
| `e-Invoice - IRN`, `e-Invoice - Ack No.`, `e-Invoice - Ack Date` † | when present on the invoice | — (not applicable to the recipient's books by default) | when present | — | X |
| `e-Way Bill No.`, `e-Way Bill Date` † | when present | when present | | | X |
| `Original Invoice No.`, `Original Invoice - Date` † | — | — | original invoice | original invoice | X |
| `Reason for Issuing Note` † | — | — | when present | when present | X |

† Appended column. Appended only if at least one voucher in the workbook uses it, and only with headers present verbatim in the template's Read Me field list.

## Ledger-entry rows

| Entry | Sales | Purchase | Credit Note | Debit Note | Amount |
|---|---|---|---|---|---|
| Party ledger | Dr | Cr | Cr | Dr | grand total (as printed on the invoice) |
| Sales / purchase ledger, one row per mapped ledger | Cr | Dr | Dr | Cr | sum of taxable values of lines mapped to that ledger |
| Freight, packing, other charges | Cr | Dr | Dr | Cr | charge amount |
| Invoice-level discount (separate ledger, if mapped) | Dr | Cr | Cr | Dr | discount amount |
| CGST / SGST / UTGST / IGST / Cess duty ledgers | Cr (output) | Dr (input) | Dr (output) | Cr (input) | tax amount per ledger |
| TCS (seller collects) | Cr | Dr | | | amount |
| Round off | Cr if +, Dr if − | Dr if +, Cr if − | Dr if +, Cr if − | Cr if +, Dr if − | absolute value |

Before writing, the exporter checks that Σ Dr = Σ Cr to the paisa. A voucher that does not balance is excluded and explained in the exception report. It is never forced to balance.

TDS is **not** posted unless the company asks for it. By default it is booked at payment, under Indian practice, and a TDS amount printed on an invoice is kept in the data model and shown to the reviewer.

When the company's masters were read from Tally and *Deduct TDS on purchase bills* is ticked (`deduct_tds`), a purchase voucher whose expense ledger has a TDS nature of payment in Tally also gets:

| Entry | Purchase | Amount |
|---|---|---|
| TDS duty ledger of that nature (e.g. `TDS Payable - Professional Fees`) | Cr | base × rate, rounded to the rupee |
| Party ledger | Cr, reduced by the TDS | gross total − TDS |

The base is the taxable value of the lines posted to that nature's ledgers (GST excluded). The rate is the nature's rate with PAN; without a PAN on the party ledger, its no-PAN rate. Where the nature has different rates for individuals and others and the party's deductee type does not say which, at or under the nature's threshold, or with no nature found, no TDS is posted and the document needs review. The narration names the section, rate and base. The TDS details are written too, so the deduction can reach Tally's TDS reports:

| Row | Columns |
|---|---|
| expense ledger | `TDS - Nature of Payments` (the nature's name in Tally), `TDS - Assessable Value` (the ledger amount) |
| TDS duty ledger | `TDS Bill Allocations - Type of Ref` `New Ref`, `- Name` (the bill: supplier invoice number), `- TDS Nature of Payment`, `- Party Ledger`, `- Expenses Ledger`, `- Duty Ledger`, `- Assessable Amount`, `- Payable Amount` |

With more than one expense ledger of the same nature, the duty ledger has one bill allocation per expense ledger (further ones on rows beneath it); each is rounded to the rupee and the last takes the remainder, so they add up to the TDS posted. These columns come from the template's Read Me; how TallyPrime takes them has not yet been checked in an import.

Other rules taken from the masters:

* **Service bills:** a purchase line whose SAC (starting `99`) is set on exactly one expense ledger in Tally is posted to that ledger (`purchase_ledger_by_sac`) as an accounting entry, not to the purchase ledger.
* **Exports:** a sale to a buyer outside India (or place of supply `96`) goes to `sales_ledger_export` when set.
* **Foreign-currency parties:** a party ledger kept in another currency in Tally (`foreign_currency_ledgers`) is left out of the export with a reason, because the template has no currency or exchange-rate column.
* **Reverse charge:** a document marked reverse charge writes `Applicable for Reverse Charge` = `Yes`. No GST is posted in the voucher; Tally computes the liability.

## Inventory columns (`Change Mode` = `Item Invoice`)

| Column | Value | Source |
|---|---|---|
| `Item Name` | mapped Tally stock item name | C (stock item mapping), U |
| `Billed Quantity` | quantity | X |
| `Item Rate` | rate per unit; for a line with a discount, the net rate (amount ÷ quantity, to the paisa) | X / D |
| `Item Rate per` | Tally unit symbol mapped from the invoice UOM (e.g. `Nos`) | C |
| `Item Amount` | line taxable value | X / D |
| `Item Allocations - Godown Name` † | `godown`: *Main Location* unless the company's masters show it renamed | C |

A line discount is not written to `Discount Amount`: in the field report TallyPrime left the Disc % column empty and posted quantity × rate different from the amount. The net rate keeps quantity × rate equal to the amount. ### One layout for every company

The workbook layout is the same whatever the client's Tally setup, so a file that imports into one company imports into another with the same masters:

* Voucher Date, Voucher Type Name and Voucher Number on every row; one number per voucher.
* Every stock line carries a godown. A company with several godowns needs one, and a company with one still has its primary godown *Main Location*, where Tally places stock anyway. Only the name can differ: the masters reader sets `godown` when the company's only godown is not called *Main Location*, and asks when there are several and none is.
* A party line carries its bill allocation (`New Ref`) whenever `bill_by_bill` is on (the default).
* Line discounts as a net rate; TDS columns only on vouchers that deduct TDS.

What the masters change are names (ledgers, voucher types, godown, units) and which invoices can be exported at all, never the layout. They also produce notes and warnings:

| Tally setting | Read from | Effect |
|---|---|---|
| Maintain in batches, per stock item | `isbatchwiseon` | `batch_items`: a line for one is exported with a warning, as the invoice gives no batch |
| Method of voucher numbering, per voucher type | `vouchernumberseries` | a note when Tally numbers automatically and will replace the file's numbers |
| TDS on expense ledgers and parties, TDS rates | ledgers, TDS Rate masters | TDS natures, parties and rates (deducted only with `deduct_tds`) |
| Ledger currency | `currencyname` | `foreign_currency_ledgers`: those parties are left out |

The first item of each sales/purchase ledger shares that ledger's row, and further items for the same ledger go on item-only rows directly beneath it. This matches the official sample layout.

## Bill allocations (optional, per company)

| Column | Value |
|---|---|
| `Bill Type of Ref` † | `New Ref` |
| `Bill Name` † | sales: invoice number; purchase: supplier invoice number |
| `Bill Amount` † | grand total |
| `Bill Amount - Dr/Cr` † | same side as the party ledger |

Written on the party-ledger row only. Enabled per company ("party ledgers maintain bill-by-bill balances").

## Grouping of export files

One workbook per export, holding every exported voucher of that company: sales, purchase, credit and debit notes, in item or accounting mode. Each row carries its own voucher type and change mode, so they share the template's one data sheet. The download is named `Tally_<Company>_<DD-MM-YYYY_HHMM>.xlsx` (IST). Documents left out, warnings and the masters required are shown in the app beside the download, not written into the workbook. Exports made before this change were ZIP packages of grouped workbooks and remain downloadable.
