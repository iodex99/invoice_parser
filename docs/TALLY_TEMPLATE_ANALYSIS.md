# Tally template analysis

This document answers, for each supplied template, the ten questions in the master brief. Evidence comes from three sources, labelled where used:

- **[T]** the supplied template itself (`import templates/`), audited by `scripts/audit_templates.py`;
- **[S]** TallyPrime's official "sample Excel files with data", downloaded from help.tallysolutions.com on 2026-12-07 (*Sales Voucher in Default Template with GST, E-way and E-invoice details*, *Sales Voucher with bill allocations*, *Sales Voucher with Accounting and cost centre allocation*, *Sales Voucher with multicurrency*, *Vouchers in Default Template*, *Sales Order with Accounting Allocation*). These were inspected only; they are not shipped and not used as export templates;
- **[H]** TallyHelp text pages: *Import Data using Any Excel File*, *How to Import Data using Sample Excel Files*, *Import Data into TallyPrime*, *Map Data from Multiple Rows & Columns*, *Map Top & Bottom Voucher Entries*.

## Layout rules that apply to every voucher template

1. **Voucher boundaries.** [S] Every sample starts a voucher on a row where `Voucher Date`, `Voucher Type Name` and `Voucher Number` are filled. All following rows of that voucher leave those columns empty. The next filled `Voucher Date` starts a new voucher. [H] does not state this in text, so it is treated as "established by official samples, not yet verified by a live import". **Superseded by a field report (December 2026):** an import of that layout was read by TallyPrime as fewer, merged vouchers; with the three columns repeated on every row of a voucher and a distinct number per voucher it imported whole. The exporter now repeats them (see `TALLY_FIELD_MAPPING.md`).
2. **Ledger entries are rows.** One row per ledger entry: party ledger first, then sales/purchase ledger(s), then duty ledgers ([S] all sales samples).
3. **Amounts are positive with an explicit side.** `Ledger Amount` is positive; `Ledger Amount Dr/Cr` holds `Dr` or `Cr` ([S], [H] *Map Data from Multiple Rows*: "Ledger Amount Dr/Cr with DrCr").
4. **Inventory lines.** In `Change Mode` = `Item Invoice`, an item on the same row as a sales/purchase ledger belongs to that ledger; further item-only rows (ledger columns blank) also belong to it ([S] GST sample rows 3–4, 8–9).
5. **Multi-line addresses.** Extra address lines go in `Buyer/Supplier - Address` on continuation rows ([S] GST sample rows 2–3).
6. **Dates** are real Excel dates (sample formats `d-mmm-yy` and `dd/mmm/yyyy`). Numbers are numeric cells ([S]).
7. **Change Mode.** `Item Invoice` for inventory invoices ([S]); `Accounting Invoice` for invoices without inventory ([H] *Map Data from Multiple Rows & Columns*). Allowed values per Read Me [T]: As Voucher, Item Invoice, Accounting Invoice, Use for Stock Journal, Use for Manufacturing Journal, Use for Inter-Godown/Location Transfers, Payslip.
8. **Masters must already exist.** [H]: "The masters or other dependent data required for the import already exist in the company data." Exceptions (invalid names, missing mandatory fields, incorrect GST details, duplicates) are reported by TallyPrime's Exceptions Report depending on the chosen import behaviour.
9. **Formulas.** [S] files use formulas for totals (`=L3+L5+L6`). The application never writes formulas; it writes computed decimal values so the workbook is deterministic and safe.

## 1. `AccountingVouchers.xlsx` — export supported

1. **Purpose.** Accounting vouchers in voucher/invoice mode: Sales, Purchase, Credit Note, Debit Note, Journal, Payment, Receipt, Contra. The voucher type is a column value, so one workbook can hold several voucher types; the application still writes one workbook per company × voucher category × template (see `TALLY_FIELD_MAPPING.md`).
2. **Accounting data required.** Mandatory [T]: Voucher Type Name, Voucher Date, Ledger Name, Ledger Amount. A balanced set of Dr/Cr ledger entries per voucher.
3. **Extractable from invoices.** Voucher/invoice date, invoice number (becomes `Voucher Number` for sales, `Reference No.` for purchases), party address/pincode/state/GSTIN/place of supply, item names, quantities, units, rates, taxable values, tax amounts, charges, round-off, grand total, IRN, Ack No/Date, e-way bill number, PO number, original invoice reference for notes.
4. **From local company configuration.** Tally ledger names (party, sales, purchase, CGST/SGST/IGST/cess input and output, freight, discount, round-off), voucher type names, stock item names, unit symbols, GST registration name, bill-by-bill preference, voucher numbering preference.
5. **Requires user input/confirmation.** Ledger and stock-item mappings that are not yet known; company assignment when uncertain; classification when uncertain; any field failing validation.
6. **Line items.** Item rows under the sales/purchase ledger row, `Change Mode` = `Item Invoice`. Without inventory, one ledger row per sales/purchase ledger (grouped by mapped ledger, usually by GST rate), `Change Mode` = `Accounting Invoice`.
7. **Multiple invoices.** Consecutive voucher blocks in the same sheet, each starting with a filled `Voucher Date`.
8. **Taxes, discounts, adjustments.** Separate duty-ledger rows (as in [S]); freight/packing/other charges as ledger rows; invoice-level discount as a separate ledger row or netted into taxable values according to company mapping; round-off as a ledger row whose side depends on its sign. Line discounts are written as a net item rate; TallyPrime did not take `Discount Amount` in the field report.
9. **Supplementary mapping files.** Not required: the sample-file import maps headers internally. No `.tsf` files were supplied.
10. **Limitations/dependencies.** Masters must exist with identical names; voucher types must exist; bill allocation columns require bill-wise ledgers; GST rate/HSN fields are left to TallyPrime masters by default (tax amounts are posted explicitly on duty ledgers). Multicurrency is not generated. Not yet verified by a live TallyPrime import.

## 2. `InventoryVouchers.xlsx` — catalogued, not exported

1. Purpose: inventory vouchers (Delivery Note, Receipt Note, Rejections, Stock Journal, Physical Stock, Material In/Out). Read Me sections include Source/Destination Godown, Customer's/Supplier's Name and Address, Additional Cost, Accounting Allocation.
2. Mandatory [T]: Voucher Type Name, Voucher Date, Ledger Name, Ledger Amount.
3–8. Not mapped: purchase/sales invoices are recorded as accounting vouchers in item-invoice mode, which already moves stock. Delivery challans are identified by the classifier as non-voucher documents.
9. No supplementary file needed.
10. An adapter can be added later (for example Delivery Note from delivery challans) once the firm asks for it and it is verified.

## 3. `OrderVouchers.xlsx` — catalogued, not exported

1. Purpose: Sales Order / Purchase Order (also job-work orders; Read Me has Component Allocation, Process Instruction).
2. Mandatory [T]: Voucher Type Name, Voucher Date.
3–8. Not mapped. The brief requires purchase orders and sales orders not to become accounting vouchers; they are identified and excluded.
10. Order export could be offered later as a separate, explicitly chosen export.

## 4. `PayrollVouchers.xlsx` — out of scope

Attendance and payroll vouchers (Employee, Pay Head). Invoices carry no payroll data. Catalogued for completeness.

## 5. `AllMasters.xlsx` — new masters supported

TallyPrime's own *All Masters* sample, with a data sheet and a Read Me for each kind of master. An export uses it when its vouchers need names the client's Tally does not have.

1. **Sheets filled:** `Ledger`, `Unit`, `Godown`, `Stock Item`. The other sheets stay as supplied.
2. **Where values come from:** the reviewed invoices (name, GSTIN, PAN, address, HSN, unit) and how the voucher uses the ledger (its group). Anything not known is left empty.
3. **Left to a person:** voucher types, TDS ledgers and anything else the template cannot create or the app cannot know. They are listed with the export.
4. **Checks:** the same as for vouchers: the template must match the audited file, only Read-Me-listed columns are added, values only, and the workbook is re-read before release.

The import of this file into TallyPrime has not been verified by Off Manual yet; see `TALLY_COMPATIBILITY.md`.
