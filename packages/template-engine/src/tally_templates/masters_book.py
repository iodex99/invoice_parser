"""Masters an export needs that the client's Tally does not have yet, written into Tally's own masters template.

A new supplier, item or unit on an invoice must exist in Tally before its voucher can be imported. Instead of asking
someone to create each one by hand, the app fills TallyPrime's "All Masters" sample workbook with them: import that
file first, then the vouchers.

The same rules as for vouchers (see ``writer``): the template must be byte-identical to the audited one, its sheets,
Read Me and headers are not changed, only columns its Read Me lists are added, values only, and the result is
re-opened and checked before it is released. Values come from the reviewed invoices (name, GSTIN, address, HSN, rate)
and from how the voucher uses the ledger (its group); anything not known is left empty. What the template cannot
create, or the app cannot know (voucher types, TDS ledgers), is returned as a list for a person.
"""

from __future__ import annotations

import hashlib
from collections import OrderedDict
from collections.abc import Iterable
from copy import copy
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

from invoice_engine.gstin import STATE_CODES
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.worksheet import Worksheet

from .registry import TemplateError, TemplateSpec, raw_header, template_spec, verify_template_file
from .vouchers import LedgerEntry, PartyDetails, Voucher, name_key
from .writer import Check, VerificationReport, clean_text

# kind (as ``masters_required`` keys it) -> the template registry entry of its sheet, in the order Tally needs them
SHEETS = {
    "Ledger": "masters_ledger",
    "Unit": "masters_unit",
    "Godown": "masters_godown",
    "Stock item": "masters_stock_item",
}
_TAX_TYPES = {"cgst": "CGST", "sgst": "SGST/UTGST", "utgst": "SGST/UTGST", "igst": "IGST", "cess": "Cess"}
# GST portal state names that TallyPrime spells with "&"
_TALLY_STATES = {
    "01": "Jammu & Kashmir",
    "26": "Dadra & Nagar Haveli and Daman & Diu",
    "28": "Andhra Pradesh",
    "35": "Andaman & Nicobar Islands",
}
# unit quantity codes of the GST portal, as Tally lists them
UQC = {
    "BAG": "BAGS", "BAL": "BALE", "BDL": "BUNDLES", "BKL": "BUCKLES", "BOX": "BOX", "BTL": "BOTTLES",
    "BUN": "BUNCHES", "CAN": "CANS", "CBM": "CUBIC METERS", "CCM": "CUBIC CENTIMETERS", "CMS": "CENTIMETERS",
    "CTN": "CARTONS", "DOZ": "DOZENS", "DRM": "DRUMS", "GMS": "GRAMMES", "GRS": "GROSS", "KGS": "KILOGRAMS",
    "KLR": "KILOLITRE", "KME": "KILOMETRE", "LTR": "LITRES", "MLT": "MILILITRE", "MTR": "METERS",
    "MTS": "METRIC TON", "NOS": "NUMBERS", "PAC": "PACKS", "PCS": "PIECES", "PRS": "PAIRS", "QTL": "QUINTAL",
    "ROL": "ROLLS", "SET": "SETS", "SQF": "SQUARE FEET", "SQM": "SQUARE METERS", "SQY": "SQUARE YARDS",
    "TBS": "TABLETS", "THD": "THOUSANDS", "TON": "TONNES", "TUB": "TUBES", "UNT": "UNITS", "YDS": "YARDS",
}  # fmt: skip
_WHOLE_UNITS = {"NOS", "PCS", "BOX", "SET", "PAC", "BAG", "BTL", "CTN", "DOZ", "PRS", "ROL", "UNT", "BDL", "CAN"}


@dataclass
class NewMaster:
    kind: str
    name: str
    fields: dict[str, Any] = field(default_factory=dict)  # template column -> value
    address: list[str] = field(default_factory=list)  # one line per row, as Tally's own samples have them

    @property
    def group(self) -> str | None:
        g = self.fields.get("Group Name")
        return str(g) if g else None


@dataclass
class MastersPlan:
    """The masters to create, and the names that only a person can create in Tally."""

    create: list[NewMaster] = field(default_factory=list)
    by_hand: dict[str, list[str]] = field(default_factory=dict)


def year_start(d: date) -> date:
    """The first day of the Indian financial year ``d`` falls in."""
    return date(d.year if d.month >= 4 else d.year - 1, 4, 1)


def _state(p: PartyDetails) -> str | None:
    code = (p.gstin or "")[:2]
    if code:
        return _TALLY_STATES.get(code) or STATE_CODES.get(code) or p.state
    return p.state


def _party(name: str, group: str, p: PartyDetails, since: date, *, bill_wise: bool) -> NewMaster:
    f: dict[str, Any] = {
        "Group Name": group,
        "State": _state(p),
        "Country": p.country or "India",
        "Pincode": p.pincode,
        "Maintain balances bill-by-bill": "Yes" if bill_wise else None,
        "Mailing Name": p.mailing_name,
    }
    if p.mailing_name or p.address_lines:
        f["Mailing Details - Applicable From"] = since
    if (p.country or "India").strip().casefold() in ("india", "in", "bharat"):
        f["GST Registration - Applicable From"] = since
        f["GST Registration Type"] = p.registration_type
        f["GST Registration - GSTIN/UIN"] = p.gstin
        f["PAN/IT No."] = p.gstin[2:12] if p.gstin else None
    return NewMaster("Ledger", name, {k: v for k, v in f.items() if v}, [a for a in p.address_lines if a][:5])


def _ledger(e: LedgerEntry, outward: bool) -> NewMaster | None:
    """A ledger that is not a party, under the group its use calls for."""
    if e.role == "sales_ledger" or e.role == "purchase_ledger":
        f: dict[str, Any] = {"Group Name": "Sales Accounts" if outward else "Purchase Accounts"}
        if e.items:
            f["Inventory values are affected"] = "Yes"
        return NewMaster("Ledger", e.ledger, f)
    if e.role == "tax" and e.tax_head in _TAX_TYPES:
        return NewMaster(
            "Ledger",
            e.ledger,
            {"Group Name": "Duties & Taxes", "Type of Duty/Tax": "GST", "Tax Type (GST)": _TAX_TYPES[e.tax_head]},
        )
    group = {"charges": "Indirect Incomes" if outward else "Direct Expenses", "round_off": "Indirect Expenses"}
    return NewMaster("Ledger", e.ledger, {"Group Name": group[e.role]}) if e.role in group else None


def plan_masters(vouchers: Iterable[Voucher], missing: dict[str, list[str]], *, bill_wise: bool = True) -> MastersPlan:
    """What to create for the names an export needs and Tally does not have (``missing_masters``)."""
    todo = {kind: {name_key(n): n for n in names} for kind, names in missing.items()}
    made: OrderedDict[tuple[str, str], NewMaster] = OrderedDict()
    vouchers = list(vouchers)
    since = year_start(min((v.date for v in vouchers), default=date.today()))
    seen_values: dict[str, dict[str, set[Any]]] = {}

    def want(kind: str, name: str) -> bool:
        return name_key(name) in todo.get(kind, {}) and (kind, name_key(name)) not in made

    for v in vouchers:
        outward = v.category.value in ("sales", "credit_note")
        for i, e in enumerate(v.entries):
            if want("Ledger", e.ledger):
                group = "Sundry Debtors" if outward else "Sundry Creditors"
                m = _party(e.ledger, group, v.party, since, bill_wise=bill_wise) if i == 0 else _ledger(e, outward)
                if m is not None:
                    made[("Ledger", name_key(e.ledger))] = m
            for a in e.items:
                if a.godown and want("Godown", a.godown):
                    made[("Godown", name_key(a.godown))] = NewMaster("Godown", a.godown)
                if want("Unit", a.unit):
                    made[("Unit", name_key(a.unit))] = _unit(a.unit, since)
                key = name_key(a.stock_item)
                if key not in todo.get("Stock item", {}):
                    continue
                if ("Stock item", key) not in made:
                    made[("Stock item", key)] = NewMaster(
                        "Stock item", a.stock_item, {"Units": a.unit, "GST Applicability": "Applicable"}
                    )
                values = seen_values.setdefault(key, {"hsn": set(), "rate": set(), "unit": set()})
                values["hsn"].add(a.hsn)
                values["rate"].add(a.gst_rate)
                values["unit"].add(name_key(a.unit))
    for key, values in seen_values.items():
        m = made[("Stock item", key)]
        m.fields["Type of Supply"] = "Goods"
        hsn, rate = _only(values["hsn"]), _only(values["rate"])
        if hsn:  # invoices that disagree settle nothing: the value is left for a person
            m.fields |= {"HSN/SAC - Applicable From": since, "HSN/SAC Details": "Specify Details Here", "HSN/SAC": hsn}
        if rate:  # 0% may be exempt, nil-rated or an export: not for the app to say
            m.fields |= {
                "GST Rate - Applicable From": since,
                "GST Rate Details": "Specify Details Here",
                "GST - Taxability Type": "Taxable",
                "IGST Rate": rate,
                "CGST Rate": rate / 2,
                "SGST/UTGST Rate": rate / 2,
            }
    plan = MastersPlan(create=list(made.values()))
    for kind, names in todo.items():
        left = [n for k, n in names.items() if (kind, k) not in made]
        if left:
            plan.by_hand[kind] = left
    return plan


def _only(values: set[Any]) -> Any:
    return next(iter(values)) if len(values) == 1 else None


def _unit(symbol: str, since: date) -> NewMaster:
    f: dict[str, Any] = {"Type of Unit": "Simple"}
    code = symbol.upper().strip(". ")
    code = code if code in UQC else f"{code}S" if f"{code}S" in UQC else ""
    if code:
        f |= {
            "Formal name": UQC[code].capitalize(),
            "Number of decimal places": Decimal(0 if code in _WHOLE_UNITS else 3),
            "Unit Quantity Code (UQC)": f"{code}-{UQC[code]}",
            "Unit Quantity Code (UQC) - Applicable From": since,
        }
    return NewMaster("Unit", symbol, f)


# ------------------------------------------------------------------------------------------ writing
def _name_column(spec: TemplateSpec) -> str:
    return spec.base_columns[0]  # "Name", or "Symbol" for units


def _header(spec: TemplateSpec, column: str) -> str:
    """A column's header as Tally spells it: a supplied one ("Group Name " has a trailing space), else the Read Me's."""
    for h in spec.base_columns:
        if h.strip() == column:
            return h
    if column not in spec.appendable_columns or column not in spec.readme_fields:
        raise TemplateError(f"column {column!r} is not allowed by the template Read Me")
    return raw_header(spec, column)


def _columns(spec: TemplateSpec, masters: list[NewMaster]) -> list[str]:
    used = {c for m in masters for c, v in m.fields.items() if v not in (None, "")}
    extra = [c for c in spec.appendable_columns if c in used]
    unknown = used - set(extra) - {h.strip() for h in spec.base_columns}
    if unknown:
        raise TemplateError(f"columns {sorted(unknown)} are not allowed by the template Read Me")
    return [*spec.base_columns, *(_header(spec, c) for c in extra)]


def _rows(spec: TemplateSpec, m: NewMaster) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = [
        {_name_column(spec): m.name, **{_header(spec, c): v for c, v in m.fields.items() if v not in (None, "")}}
    ]
    for i, line in enumerate(m.address):
        if i >= len(rows):
            rows.append({})
        rows[i][_header(spec, "Address")] = line
    return rows


def _put(ws: Worksheet, row: int, col: int, value: Any, spec: TemplateSpec) -> None:
    cell = ws.cell(row=row, column=col)
    if isinstance(value, date):
        cell.value = datetime(value.year, value.month, value.day)
        cell.number_format = spec.date_format
    elif isinstance(value, Decimal):
        cell.value = value
        cell.number_format = spec.quantity_format
    else:
        cell.value = clean_text(str(value), "")
        cell.data_type = "s"  # never a formula, whatever the text starts with


def write_masters_workbook(
    masters: list[NewMaster], out_path: Path, *, template_base: Path | None = None
) -> VerificationReport:
    """Fill the template with ``masters`` and check the result. Leaves nothing at ``out_path`` when a check fails."""
    if not masters:
        raise ValueError("there are no masters to write")
    specs = {kind: template_spec(sheet) for kind, sheet in SHEETS.items()}
    wb = load_workbook(verify_template_file(specs["Ledger"], template_base))
    for kind, spec in specs.items():
        mine = [m for m in masters if m.kind == kind]
        if not mine:
            continue
        ws = wb[spec.data_sheet]
        supplied = tuple(ws.cell(row=spec.header_row, column=i + 1).value for i in range(len(spec.base_columns)))
        if supplied != spec.base_columns:
            raise TemplateError("template headers differ from the audited layout")
        columns = _columns(spec, mine)
        last = ws.cell(row=spec.header_row, column=len(spec.base_columns))
        for i, name in enumerate(columns[len(spec.base_columns) :], start=len(spec.base_columns) + 1):
            c = ws.cell(row=spec.header_row, column=i, value=name)
            c.data_type = "s"
            c.font, c.fill, c.border, c.alignment = (
                copy(last.font),
                copy(last.fill),
                copy(last.border),
                copy(last.alignment),
            )
            ws.column_dimensions[get_column_letter(i)].width = max(13, min(40, len(name) + 4))
        col = {h: i + 1 for i, h in enumerate(columns)}
        row = spec.data_start_row
        for m in mine:
            for data in _rows(spec, m):
                for h, value in data.items():
                    _put(ws, row, col[h], value, spec)
                row += 1
    out_path.parent.mkdir(parents=True, exist_ok=True)
    partial = out_path.with_name(out_path.stem + ".part.xlsx")
    try:
        wb.save(partial)
        report = verify_masters_workbook(partial, masters, template_base=template_base)
        if report.passed:
            partial.replace(out_path)
            report.path = out_path
    finally:
        partial.unlink(missing_ok=True)
    return report


def verify_masters_workbook(
    path: Path, expected: list[NewMaster], *, template_base: Path | None = None
) -> VerificationReport:
    """Re-open a written masters workbook and compare it with the template and what was to be written."""
    specs = {kind: template_spec(sheet) for kind, sheet in SHEETS.items()}
    tpl = load_workbook(verify_template_file(specs["Ledger"], template_base))
    wb = load_workbook(path)
    checks = [Check("sheet names and order unchanged", wb.sheetnames == tpl.sheetnames, f"{wb.sheetnames}")]
    written = {s.data_sheet for k, s in specs.items() if any(m.kind == k for m in expected)}

    def values(ws: Worksheet) -> list[tuple[Any, ...]]:
        return [tuple(r) for r in ws.iter_rows(values_only=True)]

    changed = [n for n in tpl.sheetnames if n not in written and values(wb[n]) != values(tpl[n])]
    checks.append(Check("Read Me and unused sheets unchanged", not changed, f"changed: {changed}" if changed else ""))
    problems: list[str] = []
    for kind, spec in specs.items():
        mine = [m for m in expected if m.kind == kind]
        if not mine:
            continue
        ws = wb[spec.data_sheet]
        headers = [ws.cell(row=spec.header_row, column=i).value for i in range(1, ws.max_column + 1)]
        while headers and headers[-1] is None:
            headers.pop()
        if tuple(headers[: len(spec.base_columns)]) != spec.base_columns:
            problems.append(f"{spec.data_sheet}: supplied headers changed")
        allowed = {raw_header(spec, c) for c in spec.readme_fields}
        bad = [h for h in headers[len(spec.base_columns) :] if h not in allowed]
        if bad or len(set(headers)) != len(headers):
            problems.append(f"{spec.data_sheet}: headers not in the Read Me or repeated: {bad}")
        rows = [r for r in ws.iter_rows(min_row=spec.data_start_row) if any(c.value is not None for c in r)]
        if any(c.data_type == "f" for r in rows for c in r):
            problems.append(f"{spec.data_sheet}: a formula was written")
        names = [str(r[0].value) for r in rows if r[0].value is not None]
        if names != [clean_text(m.name, "") for m in mine]:
            problems.append(f"{spec.data_sheet}: {len(names)} names written, {len(mine)} expected")
        if len({name_key(n) for n in names}) != len(names):
            problems.append(f"{spec.data_sheet}: a name is repeated")
        for column in spec.mandatory_columns:
            at = headers.index(column)
            if any(r[0].value is not None and r[at].value in (None, "") for r in rows):
                problems.append(f"{spec.data_sheet}: mandatory '{column.strip()}' is empty")
    checks.append(
        Check("every master written once, values only, in the template's columns", not problems, "; ".join(problems))
    )
    return VerificationReport(path, checks)


def file_digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()
