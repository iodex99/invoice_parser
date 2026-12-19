"""Access to the template registry (hand-written rules) and the generated catalog (facts read from the files)."""

from __future__ import annotations

import hashlib
import json
import os
import sys
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import Any

_REG_DIR = Path(__file__).resolve().parent / "registry"


class TemplateError(RuntimeError):
    """The supplied template is missing, modified, or not usable for export."""


@cache
def registry() -> dict[str, Any]:
    data: dict[str, Any] = json.loads((_REG_DIR / "registry.json").read_text(encoding="utf-8"))
    return data


@cache
def catalog() -> dict[str, Any]:
    data: dict[str, Any] = json.loads((_REG_DIR / "catalog.generated.json").read_text(encoding="utf-8"))
    return data


def templates_dir() -> Path:
    """Folder holding the original Tally templates: IP_TEMPLATES_DIR, the frozen app bundle, or the repository."""
    env = os.environ.get("IP_TEMPLATES_DIR")
    if env:
        return Path(env)
    frozen = getattr(sys, "_MEIPASS", None)
    if frozen:
        return Path(frozen) / "import templates"
    for parent in Path(__file__).resolve().parents:
        cand = parent / "import templates"
        if cand.is_dir():
            return cand
    return Path("import templates")


@dataclass(frozen=True)
class TemplateSpec:
    id: str
    file: str
    sha256: str
    data_sheet: str
    readme_sheet: str
    header_row: int
    data_start_row: int
    base_columns: tuple[str, ...]
    mandatory_columns: tuple[str, ...]
    appendable_columns: tuple[str, ...]
    readme_fields: frozenset[str]
    date_columns: frozenset[str]
    date_format: str
    amount_format: str
    quantity_format: str
    change_modes: dict[str, str]
    raw: dict[str, Any]

    def path(self, base: Path | None = None) -> Path:
        return (base or templates_dir()) / self.file


def template_spec(template_id: str) -> TemplateSpec:
    entry = next((t for t in registry()["templates"] if t["id"] == template_id), None)
    if entry is None:
        raise TemplateError(f"unknown template {template_id!r}")
    if not entry.get("export_supported"):
        raise TemplateError(f"template {template_id!r} is catalogued but export is not supported")
    wb = next(t for t in catalog()["workbooks"] if t["file"] == entry["file"])
    readme = next(s for s in wb["sheets"] if s.get("kind") == "readme" and s["name"] == entry["readme_sheet"])
    readme_fields = frozenset(f["name"] for f in readme["fields"])
    for col in entry.get("appendable_columns", []):
        if col not in readme_fields:  # registry must never allow a column Tally does not document
            raise TemplateError(f"registry allows column {col!r} that is not in the template Read Me")
    sha = entry["template_version"].split(":", 1)[1]
    return TemplateSpec(
        id=entry["id"],
        file=entry["file"],
        sha256=sha,
        data_sheet=entry["data_sheet"],
        readme_sheet=entry["readme_sheet"],
        header_row=entry["header_row"],
        data_start_row=entry["data_start_row"],
        base_columns=tuple(entry["base_columns_exact"]),
        mandatory_columns=tuple(entry["mandatory_columns"]),
        appendable_columns=tuple(entry.get("appendable_columns", [])),
        readme_fields=readme_fields,
        date_columns=frozenset(entry.get("date_columns", [])),
        date_format=entry.get("date_number_format", "d-mmm-yy"),
        amount_format=entry.get("amount_number_format", "0.00"),
        quantity_format=entry.get("quantity_number_format", "0.###"),
        change_modes=entry.get("change_mode_values", {}),
        raw=entry,
    )


def raw_header(spec: TemplateSpec, name: str) -> str:
    """A Read Me field exactly as the template spells it. Some end in a no-break space, and Tally's own samples keep
    it in the column header."""
    wb = next(t for t in catalog()["workbooks"] if t["file"] == spec.file)
    readme = next(s for s in wb["sheets"] if s["name"] == spec.readme_sheet)
    return next(str(f["raw_name"]) for f in readme["fields"] if f["name"] == name)


def verify_template_file(spec: TemplateSpec, base: Path | None = None) -> Path:
    """Return the template path after checking it is byte-identical to the audited version."""
    path = spec.path(base)
    if not path.exists():
        raise TemplateError(f"Tally template not found: {path}")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != spec.sha256:
        raise TemplateError(
            f"Tally template {spec.file} differs from the audited version (sha256 {digest[:12]}..., "
            f"expected {spec.sha256[:12]}...). Re-run the template audit before exporting."
        )
    return path
