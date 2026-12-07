"""Export package: grouped Tally workbooks, exception report, masters checklist, README and manifest in one ZIP.

Grouping: one workbook per company GST registration x voucher category x change mode x financial year, so a
firm can import (and if needed re-import) one slice at a time. Every workbook is verified structurally after it
is written; if any check fails the package is not produced at all.
"""

from __future__ import annotations

import hashlib
import json
import re
import tempfile
import zipfile
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Font

from .registry import template_spec
from .vouchers import BuildIssue, Voucher
from .writer import VerificationReport, clean_text, verify_accounting_workbook, write_accounting_workbook

PACKAGE_FORMAT = 1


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
    zip_path: Path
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


def financial_year(d: date) -> str:
    start = d.year if d.month >= 4 else d.year - 1
    return f"{start}-{(start + 1) % 100:02d}"


def _safe(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", s).strip("-") or "x"


def _group_name(gstin: str | None, v: Voucher) -> str:
    mode = "Items" if v.change_mode == "Item Invoice" else "Accounting"
    return _safe(f"{v.voucher_type_name}_{mode}_FY{financial_year(v.date)}_{gstin or 'NoGSTIN'}") + ".xlsx"


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def masters_required(vouchers: list[Voucher]) -> dict[str, list[str]]:
    ledgers: Counter[str] = Counter()
    items: Counter[str] = Counter()
    units: Counter[str] = Counter()
    vtypes: Counter[str] = Counter()
    for v in vouchers:
        vtypes[v.voucher_type_name] += 1
        for e in v.entries:
            ledgers[e.ledger] += 1
            for a in e.items:
                items[a.stock_item] += 1
                units[a.unit] += 1
    return {
        "Voucher type": sorted(vtypes),
        "Ledger": sorted(ledgers),
        "Stock item": sorted(items),
        "Unit": sorted(units),
    }


def _write_exceptions(
    path: Path, excluded: list[ExportItem], warnings: list[tuple[str, str]], masters: dict[str, list[str]]
) -> None:
    wb = Workbook()
    ws = wb.active
    ws.title = "Excluded documents"
    bold = Font(bold=True)

    def row(sheet: object, values: list[object], header: bool = False) -> None:
        sheet.append([clean_text(str(v), "Voucher Narration") if isinstance(v, str) else v for v in values])  # type: ignore[attr-defined]
        for c in sheet[sheet.max_row]:  # type: ignore[attr-defined,index]
            if isinstance(c.value, str):
                c.data_type = "s"
            if header:
                c.font = bold

    row(ws, ["Document", "Reference", "Reason", "Details"], header=True)
    for it in excluded:
        for issue in it.issues or [BuildIssue("not_exportable", "No voucher could be built.")]:
            if issue.severity == "error" or it.voucher is None:
                row(ws, [it.source_name, it.source_ref, issue.code, issue.message])
    ws2 = wb.create_sheet("Warnings")
    row(ws2, ["Document", "Details"], header=True)
    for name, msg in warnings:
        row(ws2, [name, msg])
    ws3 = wb.create_sheet("Masters required")
    row(ws3, ["Master type", "Name (must exist in TallyPrime exactly as written)"], header=True)
    for kind, names in masters.items():
        for n in names:
            row(ws3, [kind, n])
    for sheet in (ws, ws2, ws3):
        for col, width in zip("ABCD", (40, 24, 28, 90), strict=False):
            sheet.column_dimensions[col].width = width
    wb.save(path)


_README = """Tally import package - {company}
Generated: {generated} by Invoice Parser {version}

CONTENTS
{files}
  Exceptions.xlsx - documents NOT included and why, warnings, and the masters this package needs
  manifest.json   - SHA-256 of every file in this package

BEFORE IMPORTING
1. Back up the TallyPrime company.
2. Open Exceptions.xlsx > "Masters required". Every voucher type, ledger, stock item and unit listed there
   must already exist in TallyPrime with exactly the same name. Create or rename masters first.
3. Use TallyPrime 7.0 or later (Excel voucher import).

IMPORTING
Gateway of Tally > Import > Transactions (Vouchers) > choose the .xlsx file > Mapping template: Default
(the files use TallyPrime's own Accounting Vouchers template columns). For "Behaviour of import if voucher
already exists" choose as per your practice; for exceptions choose "Record exceptions and import" and review
the exception report TallyPrime shows after import.

VERIFICATION STATUS
Each workbook was checked after writing: original sheets and headers unchanged, only Read-Me-documented
columns added, no formulas, every voucher balanced (total Dr = total Cr), mandatory columns filled.
This release has NOT been verified by importing into a running TallyPrime installation. Import into a test
company first and compare totals before importing into the live company.

PRIVACY
This package contains client accounting data. It was produced entirely on this computer and was not sent
anywhere. Share it only through your firm's approved channels.
"""


def build_export_package(
    items: list[ExportItem],
    out_zip: Path,
    *,
    company_name: str,
    generator_version: str,
    generated_at: datetime | None = None,
    template_base: Path | None = None,
) -> ExportSummary:
    generated_at = generated_at or datetime.now()
    exportable = [it for it in items if it.exportable]
    excluded = [it for it in items if not it.exportable]
    groups: dict[str, list[Voucher]] = defaultdict(list)
    warn_rows: list[tuple[str, str]] = []
    for it in exportable:
        assert it.voucher is not None
        groups[_group_name(it.company_gstin, it.voucher)].append(it.voucher)
        warn_rows.extend((it.source_name, f"{w.code}: {w.message}") for w in it.issues if w.severity == "warning")
    all_vouchers = [v for vs in groups.values() for v in vs]
    masters = masters_required(all_vouchers)
    spec = template_spec("accounting_vouchers")

    with tempfile.TemporaryDirectory(prefix="ip-export-") as td:
        tmp = Path(td)
        infos: list[WorkbookInfo] = []
        failed: list[VerificationReport] = []
        for name in sorted(groups):
            path = tmp / name
            res = write_accounting_workbook(groups[name], path, template_base=template_base)
            warn_rows.extend((name, w) for w in res.warnings)
            rep = verify_accounting_workbook(path, groups[name], template_base=template_base)
            if not rep.passed:
                failed.append(rep)
            infos.append(WorkbookInfo(name, res.vouchers, res.rows, _sha256(path), rep))
        if failed:
            raise PackageVerificationError(failed)
        exc_path = tmp / "Exceptions.xlsx"
        _write_exceptions(exc_path, excluded, warn_rows, masters)
        files_txt = "\n".join(f"  {i.name} - {i.vouchers} voucher(s)" for i in infos) or "  (no vouchers to import)"
        readme = _README.format(
            company=company_name,
            generated=generated_at.strftime("%d-%m-%Y %H:%M"),
            version=generator_version,
            files=files_txt,
        )
        (tmp / "README.txt").write_text(readme.replace("\n", "\r\n"), encoding="utf-8")
        manifest = {
            "package_format": PACKAGE_FORMAT,
            "generated_at": generated_at.isoformat(timespec="seconds"),
            "generator_version": generator_version,
            "template": {"file": spec.file, "sha256": spec.sha256},
            "verification": "structural",
            "tally_import_verified": False,
            "counts": {"exported": len(exportable), "excluded": len(excluded)},
            "files": {i.name: {"sha256": i.sha256, "vouchers": i.vouchers, "rows": i.rows} for i in infos}
            | {"Exceptions.xlsx": {"sha256": _sha256(exc_path)}, "README.txt": {"sha256": _sha256(tmp / "README.txt")}},
        }
        (tmp / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        out_zip.parent.mkdir(parents=True, exist_ok=True)
        partial = out_zip.with_suffix(".part")
        with zipfile.ZipFile(partial, "w", compression=zipfile.ZIP_DEFLATED) as z:
            for i in infos:
                z.write(tmp / i.name, i.name)
            for extra in ("Exceptions.xlsx", "README.txt", "manifest.json"):
                z.write(tmp / extra, extra)
        partial.replace(out_zip)
    return ExportSummary(out_zip, infos, len(exportable), len(excluded), [w for _, w in warn_rows], masters)
