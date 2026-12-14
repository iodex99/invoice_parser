"""Tally export: every exportable voucher of one export in a single TallyPrime Accounting Vouchers workbook.

The workbook is a copy of the firm's own template with vouchers written into its data sheet (values only, Read-Me
columns only). Purchase, sales, credit and debit notes and item or accounting invoices can share it, because each
row names its voucher type and change mode. It is re-read and verified structurally after it is written; if a check
fails, nothing is released.

What the app shows beside the download (documents left out and why, warnings, and the masters that must exist in
Tally) is returned in the summary rather than written into the workbook, so the file stays exactly in the
template's layout for import.
"""

from __future__ import annotations

import hashlib
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from .vouchers import BuildIssue, Voucher
from .writer import VerificationReport, verify_accounting_workbook, write_accounting_workbook


@dataclass
class ExportItem:
    """One reviewed document offered for export: either a voucher, or the reasons it cannot be exported."""

    source_ref: str
    source_name: str
    company_gstin: str | None
    voucher: Voucher | None
    issues: list[BuildIssue] = field(default_factory=list)

    @property
    def exportable(self) -> bool:
        return self.voucher is not None and not any(i.severity == "error" for i in self.issues)


@dataclass
class WorkbookInfo:
    name: str
    vouchers: int
    rows: int
    sha256: str
    verification: VerificationReport


@dataclass
class ExportSummary:
    path: Path
    workbooks: list[WorkbookInfo]
    exported: int
    excluded: int
    warnings: list[str]
    masters: dict[str, list[str]]


class PackageVerificationError(RuntimeError):
    def __init__(self, reports: list[VerificationReport]) -> None:
        details = "; ".join(f"{r.path.name}: {c.name} ({c.detail})" for r in reports for c in r.failures())
        super().__init__(f"export workbook failed structural verification: {details}")
        self.reports = reports


def masters_required(vouchers: list[Voucher]) -> dict[str, list[str]]:
    ledgers: Counter[str] = Counter()
    items: Counter[str] = Counter()
    units: Counter[str] = Counter()
    vtypes: Counter[str] = Counter()
    godowns: Counter[str] = Counter()
    for v in vouchers:
        vtypes[v.voucher_type_name] += 1
        for e in v.entries:
            ledgers[e.ledger] += 1
            for a in e.items:
                items[a.stock_item] += 1
                units[a.unit] += 1
                if a.godown:
                    godowns[a.godown] += 1
    out = {
        "Voucher type": sorted(vtypes),
        "Ledger": sorted(ledgers),
        "Stock item": sorted(items),
        "Unit": sorted(units),
    }
    if godowns:
        out["Godown"] = sorted(godowns)
    return out


def build_export_workbook(
    items: list[ExportItem], out_path: Path, *, template_base: Path | None = None
) -> ExportSummary:
    """Write every exportable voucher into one workbook at ``out_path`` (``.xlsx``) and verify it.

    Raises PackageVerificationError, leaving nothing at ``out_path``, if the written workbook fails a check."""
    exportable = [it for it in items if it.exportable]
    excluded = [it for it in items if not it.exportable]
    vouchers = [it.voucher for it in exportable if it.voucher is not None]
    warnings = [
        f"{it.source_name}: {w.code}: {w.message}" for it in exportable for w in it.issues if w.severity == "warning"
    ]
    out_path.parent.mkdir(parents=True, exist_ok=True)
    partial = out_path.with_name(out_path.stem + ".part.xlsx")  # openpyxl opens only Excel file names
    try:
        res = write_accounting_workbook(vouchers, partial, template_base=template_base)
        rep = verify_accounting_workbook(partial, vouchers, template_base=template_base)
        if not rep.passed:
            raise PackageVerificationError([rep])
        partial.replace(out_path)
    finally:
        partial.unlink(missing_ok=True)
    rep.path = out_path
    info = WorkbookInfo(out_path.name, res.vouchers, res.rows, hashlib.sha256(out_path.read_bytes()).hexdigest(), rep)
    return ExportSummary(
        out_path,
        [info],
        len(exportable),
        len(excluded),
        [*warnings, *(f"{out_path.name}: {w}" for w in res.warnings)],
        masters_required(vouchers),
    )
