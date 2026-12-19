"""Audit the supplied Tally import templates and emit a machine-readable field catalog.

Usage:
    python scripts/audit_templates.py            # writes the generated catalog JSON
    python scripts/audit_templates.py --check    # fails if templates changed since the catalog was generated

The original workbooks in ``import templates/`` are opened read-only and never modified.
The output is ``packages/template-engine/src/tally_templates/registry/catalog.generated.json``.
Hand-written mapping rules live next to it in ``registry.json`` and reference this catalog.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import zipfile
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE_DIR = ROOT / "import templates"
OUT = ROOT / "packages/template-engine/src/tally_templates/registry/catalog.generated.json"

SECTION_FILL = "FFFEC530"


def _clean(text: object) -> object:
    if isinstance(text, str):
        return text.replace("\xa0", " ").strip()
    return text


def audit_workbook(path: Path) -> dict:
    raw = path.read_bytes()
    with zipfile.ZipFile(path) as zf:
        parts = sorted(zf.namelist())
    wb = openpyxl.load_workbook(path, data_only=False)
    sheets = []
    for ws in wb.worksheets:
        sheet: dict = {
            "name": ws.title,
            "state": ws.sheet_state,
            "dimensions": ws.dimensions,
            "max_row": ws.max_row,
            "max_column": ws.max_column,
            "merged_cells": sorted(str(r) for r in ws.merged_cells.ranges),
            "freeze_panes": ws.freeze_panes,
            "data_validations": [
                {"type": dv.type, "formula1": dv.formula1, "sqref": str(dv.sqref)}
                for dv in ws.data_validations.dataValidation
            ],
            "conditional_formatting": [str(r.sqref) for r in ws.conditional_formatting],
            "formulas": [
                c.coordinate
                for row in ws.iter_rows()
                for c in row
                if isinstance(c.value, str) and c.value.startswith("=")
            ],
        }
        if "(Read Me)" in ws.title:
            fields = []
            section = None
            for r in range(2, ws.max_row + 1):
                a = ws.cell(r, 1)
                if a.value is None:
                    continue
                if a.fill is not None and a.fill.fgColor is not None and a.fill.fgColor.rgb == SECTION_FILL:
                    section = _clean(a.value)
                    continue
                mandatory = bool(a.comment and "Mandatory" in a.comment.text)
                values = ws.cell(r, 3).value
                fields.append(
                    {
                        # Header text exactly as Tally expects it (only NBSP/edge whitespace normalised).
                        "name": _clean(a.value),
                        "raw_name": a.value,
                        "section": section,
                        "countries": _clean(ws.cell(r, 2).value),
                        "applicable_values": (
                            [v.strip() for v in str(values).replace("\n", ",").split(",") if v.strip()]
                            if values
                            else None
                        ),
                        "mandatory": mandatory,
                        "readme_row": r,
                    }
                )
            sheet["kind"] = "readme"
            sheet["fields"] = fields
            sheet["help_links"] = sorted(
                {c.hyperlink.target for row in ws.iter_rows() for c in row if c.hyperlink and c.hyperlink.target}
            )
        else:
            sheet["kind"] = "data"
            headers = []
            for c in ws[1]:
                if c.value is None:
                    continue
                headers.append(
                    {
                        "column": c.column_letter,
                        "index": c.column,
                        "header": c.value,  # exact, including any trailing space (e.g. 'Change Mode ')
                        "bold": bool(c.font and c.font.b),
                        "number_format": c.number_format,
                        "width": ws.column_dimensions[c.column_letter].width,
                    }
                )
            sheet["header_row"] = 1
            sheet["data_start_row"] = 2
            sheet["headers"] = headers
            sheet["has_sample_data"] = ws.max_row > 1
        sheets.append(sheet)
    props = wb.properties
    return {
        "file": path.name,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "size_bytes": len(raw),
        "zip_parts": parts,
        "defined_names": sorted(wb.defined_names.keys()),
        "properties": {
            "created": props.created.isoformat() if props.created else None,
            "modified": props.modified.isoformat() if props.modified else None,
        },
        "sheets": sheets,
    }


def build() -> dict:
    files = sorted(p for p in TEMPLATE_DIR.iterdir() if p.is_file())
    # only spreadsheets are templates; other files people keep here (exports, certificates) are theirs, and their
    # names do not belong in a committed catalog
    unsupported = [p.name for p in files if p.suffix.lower() in {".xls", ".xlsb", ".ods", ".csv"}]
    return {
        "generated_by": "scripts/audit_templates.py",
        "template_dir": "import templates",
        "unsupported_files": unsupported,
        "workbooks": [audit_workbook(p) for p in files if p.suffix.lower() in {".xlsx", ".xlsm"}],
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="verify catalog is up to date")
    args = ap.parse_args()
    catalog = build()
    text = json.dumps(catalog, indent=2, ensure_ascii=False, default=str) + "\n"
    if args.check:
        if not OUT.exists() or OUT.read_bytes().decode("utf-8").replace("\r\n", "\n") != text:
            print("Template catalog is stale or templates changed. Re-run scripts/audit_templates.py", file=sys.stderr)
            return 1
        print("Template catalog up to date.")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_bytes(text.encode("utf-8"))
    for wb in catalog["workbooks"]:
        data = [s for s in wb["sheets"] if s["kind"] == "data"]
        rm = [s for s in wb["sheets"] if s["kind"] == "readme"]
        print(
            f"{wb['file']}: data sheets={[s['name'] for s in data]} "
            f"headers={sum(len(s['headers']) for s in data)} readme fields={sum(len(s['fields']) for s in rm)}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
