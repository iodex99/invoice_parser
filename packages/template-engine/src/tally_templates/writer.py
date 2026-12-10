"""Write vouchers into the supplied TallyPrime 'Accounting Vouchers' template and verify the result.

Rules (see docs/TALLY_TEMPLATE_ANALYSIS.md and registry.json):
* the template file must be byte-identical to the audited version (SHA-256);
* sheets, sheet order, the Read Me and the 14 supplied headers are never changed;
* extra columns are appended only if their header appears verbatim in the template's Read Me field list;
* a voucher starts on a row with Voucher Date / Voucher Type Name; continuation rows leave them empty;
* amounts are positive with a Dr/Cr column; the first stock item shares its sales/purchase ledger row;
* values only - no formulas. Every text cell is stored as a string, so text that starts with '=' can never
  become a formula, and free-text fields starting with a formula trigger are prefixed with a space.
"""

from __future__ import annotations

import re
from copy import copy
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

from openpyxl import load_workbook
from openpyxl.cell.cell import Cell
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.worksheet import Worksheet

from .registry import TemplateError, TemplateSpec, template_spec, verify_template_file
from .vouchers import LedgerEntry, Voucher

_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_FORMULA_TRIGGER = ("=", "+", "-", "@", "\t", "\r")
FREE_TEXT_COLUMNS = {
    "Buyer/Supplier - Address",
    "Voucher Narration",
    "Buyer/Supplier - Mailing Name",
    "Reason for Issuing Note",
}

# Voucher attribute -> appendable Read Me column, in the order columns are appended
_OPTIONAL_COLUMNS: list[tuple[str, str]] = [
    ("reference_no", "Reference No."),
    ("reference_date", "Reference Date"),
    ("narration", "Voucher Narration"),
    ("party.mailing_name", "Buyer/Supplier - Mailing Name"),
    ("party.country", "Buyer/Supplier - Country"),
    ("party.state", "Buyer/Supplier - State"),
    ("party.registration_type", "Buyer/Supplier - GST Registration Type"),
    ("party.gstin", "Buyer/Supplier - GSTIN/UIN"),
    ("party.place_of_supply", "Buyer/Supplier - Place of Supply"),
    ("bill_name", "Bill Type of Ref"),
    ("bill_name", "Bill Name"),
    ("bill_name", "Bill Amount"),
    ("bill_name", "Bill Amount - Dr/Cr"),
    ("original_invoice_no", "Original Invoice No."),
    ("original_invoice_date", "Original Invoice - Date"),
    ("supplier_note_no", "Supplier's Debit/Credit Note No."),
    ("supplier_note_date", "Supplier's Debit/Credit Note - Date"),
    ("note_reason", "Reason for Issuing Note"),
    ("einvoice_ack_no", "e-Invoice - Ack No."),
    ("einvoice_ack_date", "e-Invoice - Ack Date"),
    ("einvoice_irn", "e-Invoice - IRN"),
    ("eway_bill_no", "e-Way Bill No."),
    ("order_no", "Order No(s)"),
    ("order_date", "Order - Date"),
    ("_discount", "Discount Amount"),
    ("_reverse_charge", "Applicable for Reverse Charge"),
]


def _attr(v: Voucher, path: str) -> Any:
    if path == "_discount":
        return any(a.discount for e in v.entries for a in e.items) or None
    if path == "_reverse_charge":
        return "Yes" if v.reverse_charge else None
    obj: Any = v
    for part in path.split("."):
        obj = getattr(obj, part)
    return obj


@dataclass
class WriteResult:
    path: Path
    vouchers: int
    rows: int
    columns: list[str]
    warnings: list[str] = field(default_factory=list)


def clean_text(value: str, column: str, warnings: list[str] | None = None) -> str:
    s = _CONTROL.sub("", str(value)).strip()
    if column in FREE_TEXT_COLUMNS and s.startswith(_FORMULA_TRIGGER):
        if warnings is not None:
            warnings.append(f"'{column}' value starting with '{s[0]}' was prefixed with a space: {s[:40]!r}")
        s = " " + s
    return s


class _SheetWriter:
    def __init__(self, ws: Worksheet, spec: TemplateSpec, columns: list[str], warnings: list[str]) -> None:
        self.ws, self.spec, self.warnings = ws, spec, warnings
        self.col = {name: i + 1 for i, name in enumerate(columns)}
        self.row = spec.data_start_row

    def put(self, r: int, column: str, value: Any) -> None:
        if value is None or value == "":
            return
        cell: Cell = self.ws.cell(row=r, column=self.col[column])
        if isinstance(value, (datetime, date)):
            cell.value = datetime(value.year, value.month, value.day)
            cell.number_format = self.spec.date_format
        elif isinstance(value, Decimal):
            cell.value = value
            cell.number_format = self.spec.quantity_format if column == "Billed Quantity" else self.spec.amount_format
        else:
            cell.value = clean_text(str(value), column, self.warnings)
            cell.data_type = "s"  # never a formula, whatever the text starts with

    def write_voucher(self, v: Voucher) -> int:
        rows: list[dict[str, Any]] = []
        p = v.party_entry
        first: dict[str, Any] = {
            "Voucher Date": v.date,
            "Voucher Type Name": v.voucher_type_name,
            "Voucher Number": v.number,
            "Buyer/Supplier - Pincode": v.party.pincode,
            "Ledger Name": p.ledger,
            "Ledger Amount": p.amount,
            "Ledger Amount Dr/Cr": p.dr_cr,
            "Change Mode ": v.change_mode,
        }
        for attr, colname in _OPTIONAL_COLUMNS:
            if colname not in self.col or attr in ("bill_name", "_discount"):
                continue
            first[colname] = _attr(v, attr)
        if v.bill_name and "Bill Name" in self.col:
            first.update(
                {
                    "Bill Type of Ref": "New Ref",
                    "Bill Name": v.bill_name,
                    "Bill Amount": p.amount,
                    "Bill Amount - Dr/Cr": p.dr_cr,
                }
            )
        rows.append(first)
        for e in v.entries[1:]:
            rows.extend(_entry_rows(e, "Discount Amount" in self.col))
        for i, line in enumerate(v.party.address_lines):
            if i >= len(rows):
                rows.append({})
            rows[i]["Buyer/Supplier - Address"] = line
        for data in rows:
            for column, value in data.items():
                self.put(self.row, column, value)
            self.row += 1
        return len(rows)


def _entry_rows(e: LedgerEntry, with_discount: bool) -> list[dict[str, Any]]:
    base: dict[str, Any] = {"Ledger Name": e.ledger, "Ledger Amount": e.amount, "Ledger Amount Dr/Cr": e.dr_cr}
    if not e.items:
        return [base]
    out = []
    for i, a in enumerate(e.items):
        row = base if i == 0 else {}
        row.update(
            {
                "Item Name": a.stock_item,
                "Billed Quantity": a.quantity,
                "Item Rate": a.rate,
                "Item Rate per": a.unit,
                "Item Amount": a.amount,
            }
        )
        if with_discount and a.discount:
            row["Discount Amount"] = a.discount
        out.append(row)
    return out


def required_columns(vouchers: list[Voucher], spec: TemplateSpec) -> list[str]:
    extra: list[str] = []
    for attr, colname in _OPTIONAL_COLUMNS:
        if colname in extra:
            continue
        if any(_attr(v, attr) not in (None, "", []) for v in vouchers):
            if colname not in spec.appendable_columns or colname not in spec.readme_fields:
                raise TemplateError(f"column {colname!r} is not allowed by the template Read Me")
            extra.append(colname)
    return [*spec.base_columns, *extra]


def write_accounting_workbook(
    vouchers: list[Voucher], out_path: Path, *, template_base: Path | None = None
) -> WriteResult:
    spec = template_spec("accounting_vouchers")
    src = verify_template_file(spec, template_base)
    unbalanced = [v for v in vouchers if not v.balanced]
    if unbalanced:
        raise ValueError(f"{len(unbalanced)} voucher(s) do not balance; they must be excluded before writing")
    wb = load_workbook(src)
    ws = wb[spec.data_sheet]
    supplied = [ws.cell(row=spec.header_row, column=i + 1).value for i in range(len(spec.base_columns))]
    if tuple(supplied) != spec.base_columns:
        raise TemplateError("template headers differ from the audited layout")
    if ws.max_row > spec.header_row and any(c.value is not None for c in ws[spec.data_start_row]):
        raise TemplateError("template data sheet is not empty")
    columns = required_columns(vouchers, spec)
    last = ws.cell(row=spec.header_row, column=len(spec.base_columns))
    last_width = ws.column_dimensions[get_column_letter(len(spec.base_columns))].width
    for i, name in enumerate(columns[len(spec.base_columns) :], start=len(spec.base_columns) + 1):
        c = ws.cell(row=spec.header_row, column=i, value=name)
        c.data_type = "s"
        c.font, c.fill, c.border, c.alignment = (
            copy(last.font),
            copy(last.fill),
            copy(last.border),
            copy(last.alignment),
        )
        ws.column_dimensions[get_column_letter(i)].width = max(last_width or 13, min(40, len(name) + 4))
    warnings: list[str] = []
    sw = _SheetWriter(ws, spec, columns, warnings)
    rows = sum(
        sw.write_voucher(v) for v in sorted(vouchers, key=lambda v: (v.date, v.number or "", v.reference_no or ""))
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(out_path)
    return WriteResult(out_path, len(vouchers), rows, columns, warnings)


# ------------------------------------------------------------------------------------------ verification
@dataclass
class Check:
    name: str
    passed: bool
    detail: str = ""


@dataclass
class VerificationReport:
    path: Path
    checks: list[Check]

    @property
    def passed(self) -> bool:
        return all(c.passed for c in self.checks)

    def failures(self) -> list[Check]:
        return [c for c in self.checks if not c.passed]


def verify_accounting_workbook(
    path: Path, expected: list[Voucher], *, template_base: Path | None = None
) -> VerificationReport:
    """Re-open a written workbook and check it structurally against the template rules and the vouchers."""
    spec = template_spec("accounting_vouchers")
    checks: list[Check] = []
    tpl = load_workbook(verify_template_file(spec, template_base))
    wb = load_workbook(path)
    checks.append(Check("sheet names and order unchanged", wb.sheetnames == tpl.sheetnames, f"{wb.sheetnames}"))
    rd_new, rd_old = wb[spec.readme_sheet], tpl[spec.readme_sheet]
    same_readme = all(
        rd_new.cell(row=r, column=c).value == rd_old.cell(row=r, column=c).value
        for r in range(1, rd_old.max_row + 1)
        for c in range(1, rd_old.max_column + 1)
    ) and (rd_new.max_row, rd_new.max_column) == (rd_old.max_row, rd_old.max_column)
    checks.append(Check("Read Me sheet unchanged", same_readme))
    ws = wb[spec.data_sheet]
    headers = [ws.cell(row=spec.header_row, column=i).value for i in range(1, ws.max_column + 1)]
    checks.append(Check("supplied headers unchanged", tuple(headers[: len(spec.base_columns)]) == spec.base_columns))
    appended = headers[len(spec.base_columns) :]
    bad = [h for h in appended if h not in spec.readme_fields]
    checks.append(Check("appended headers exist in Read Me", not bad, f"not in Read Me: {bad}" if bad else ""))
    checks.append(Check("no duplicate headers", len(set(headers)) == len(headers)))
    col = {h: i + 1 for i, h in enumerate(headers)}

    formulas = [c.coordinate for row in ws.iter_rows(min_row=spec.data_start_row) for c in row if c.data_type == "f"]
    checks.append(Check("no formulas in data rows", not formulas, f"{formulas[:5]}"))

    vouchers: list[list[int]] = []
    for r in range(spec.data_start_row, ws.max_row + 1):
        if ws.cell(row=r, column=col["Voucher Date"]).value is not None:
            vouchers.append([r])
        elif vouchers and any(ws.cell(row=r, column=c).value is not None for c in range(1, ws.max_column + 1)):
            vouchers[-1].append(r)
    checks.append(
        Check("voucher count", len(vouchers) == len(expected), f"{len(vouchers)} written, {len(expected)} expected")
    )

    problems: list[str] = []
    allowed_modes = set(spec.change_modes.values())
    for rows in vouchers:
        start = rows[0]
        for m in spec.mandatory_columns:
            if ws.cell(row=start, column=col[m]).value in (None, ""):
                problems.append(f"row {start}: mandatory '{m}' is empty")
        dv = ws.cell(row=start, column=col["Voucher Date"]).value
        if not isinstance(dv, datetime):
            problems.append(f"row {start}: Voucher Date is not a date")
        mode = ws.cell(row=start, column=col["Change Mode "]).value
        if mode not in allowed_modes:
            problems.append(f"row {start}: Change Mode {mode!r} is not one of {sorted(allowed_modes)}")
        dr = cr = Decimal(0)
        for r in rows:
            name = ws.cell(row=r, column=col["Ledger Name"]).value
            amt = ws.cell(row=r, column=col["Ledger Amount"]).value
            side = ws.cell(row=r, column=col["Ledger Amount Dr/Cr"]).value
            if name is None and amt is None:
                continue
            if name is None or amt is None or side not in ("Dr", "Cr"):
                problems.append(f"row {r}: incomplete ledger entry")
                continue
            if Decimal(str(amt)) < 0:
                problems.append(f"row {r}: negative ledger amount")
            if side == "Dr":
                dr += Decimal(str(amt))
            else:
                cr += Decimal(str(amt))
        if dr != cr:
            problems.append(f"voucher at row {start}: Dr {dr} != Cr {cr}")
    checks.append(Check("every voucher balanced and complete", not problems, "; ".join(problems[:10])))
    return VerificationReport(path, checks)
