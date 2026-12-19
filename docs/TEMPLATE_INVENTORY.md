# Template inventory

Audit date: 2026-12-07. Source folder: `import templates/` (repository root). The originals are kept byte-for-byte unchanged; CI fails if any of them changes without the generated catalog being regenerated (`python scripts/audit_templates.py --check`).

The machine-readable results are in:

- `packages/template-engine/src/tally_templates/registry/catalog.generated.json` — produced by `scripts/audit_templates.py`. Contains every sheet, header, column letter, bold (mandatory) marker, number format, merged range, data validation, formula location, Read Me field list with section, applicable countries and allowed values, and a SHA-256 per file.
- `packages/template-engine/src/tally_templates/registry/registry.json` — hand-maintained mapping rules derived from the audit.

## Files found

| File | Size | SHA-256 | Sheets | Data sheet headers | Read Me fields | Sample data rows |
|---|---|---|---|---|---|---|
| `AccountingVouchers.xlsx` | 39,299 B | `dbe92a46…ff643c` | `Accounting Voucher`, `Accounting Voucher (Read Me)` | 14 | 426 | none |
| `InventoryVouchers.xlsx` | 36,682 B | `243d4c11…60fc5cd5` | `Inventory Voucher`, `Inventory Voucher (Read Me)` | 13 | 241 | none |
| `OrderVouchers.xlsx` | 35,558 B | `d47b5e00…c47cf20` | `Order Voucher`, `Order Voucher (Read Me)` | 18 | 178 | none |
| `PayrollVouchers.xlsx` | 33,560 B | `ac5a14ef…fa1ae9f` | `Payroll Voucher`, `Payroll Voucher (Read Me)` | 15 | 50 | none |
| `AllMasters.xlsx` (added 2026-12-19) | 111,556 B | `84b0836a…637e6e43` | 26: 13 kinds of master, each with its Read Me | see the catalog | see the catalog | none |

No XLS, XLSM, CSV, `.tsf` mapping files or documentation files were present. Master templates were not in the first audit; `AllMasters.xlsx` was added on 2026-12-19. JSON exports kept in the folder are private client data: the audit ignores them and git does too.

## Common structural facts (the four voucher workbooks)

- Two visible sheets each; **no hidden sheets**, **no defined names**, **no data validation**, **no conditional formatting**, **no formulas**.
- The data sheet has a single header row (row 1) and **no sample transactions** (`max_row = 1`). There is nothing to delete before writing data.
- Header cells use fill `FFFEC530`. **Bold headers mark mandatory fields** (confirmed by the Read Me instructions and by TallyHelp: "Column headers with bold font indicate that those are mandatory").
- Header text must be used exactly. Note the trailing space in `'Change Mode '` in `AccountingVouchers.xlsx`; Tally's own sample files use the same spelling.
- The Read Me sheet lists every importable field in column A, grouped under section rows (fill `FFFEC530`), with applicable countries in column B and allowed values in column C. Mandatory fields carry a cell comment `*Mandatory Field`. Merged ranges exist only in the instruction text block of the Read Me sheet.
- The Read Me instructions (verbatim): "Use the worksheet without making any changes to the column headers to enter your business data. … Add new columns, if needed. Ensure to enter Column Headers exactly as mentioned under the List of Fields of the Read Me worksheet. Delete unwanted columns. However, do not delete columns that represent mandatory fields for vouchers."
- Each Read Me links to <https://help.tallysolutions.com/tally-prime/data-exchange-tally-prime/import-data-in-tally/>.
- The packages also contain `customXml` (SharePoint content-type metadata), `docProps/custom.xml`, printer settings and VML comment drawings. None of these affect import.

## Category coverage

| Requested category | Present? | Where |
|---|---|---|
| Sales vouchers (with and without inventory) | Yes | `AccountingVouchers.xlsx` — `Voucher Type Name` = Sales; `Change Mode` = Item Invoice / Accounting Invoice |
| Purchase vouchers (with and without inventory) | Yes | `AccountingVouchers.xlsx` — Purchase |
| GST transactions | Yes | GST fields in the Read Me of `AccountingVouchers.xlsx` (party GSTIN, place of supply, GST registration, rates, e-invoice, e-way bill) |
| Credit notes / Debit notes | Yes | `AccountingVouchers.xlsx` — Credit Note / Debit Note, with "Original Invoice Details" and "Additional Details" sections |
| Accounting vouchers (Journal, Payment, Receipt, Contra) | Yes | `AccountingVouchers.xlsx` |
| Multicurrency transactions | Partially | No currency column; TallyPrime's sample files express foreign amounts inside amount cells (e.g. `35.40$=3540`). Not produced by this application in this release. |
| Inventory vouchers (delivery/receipt notes, stock journal) | Yes | `InventoryVouchers.xlsx` |
| Sales/Purchase orders | Yes | `OrderVouchers.xlsx` |
| Payroll/attendance | Yes | `PayrollVouchers.xlsx` |
| Stock item masters | **No** | Not supplied |
| Ledger masters | **No** | Not supplied |
| Party masters | **No** | Not supplied |

See `TALLY_TEMPLATE_ANALYSIS.md` for per-template detail and `TALLY_COMPATIBILITY.md` for what has and has not been verified.
