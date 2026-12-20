"""Write THIRD_PARTY_NOTICES.md: every shipped Python package, the OCR models, bundled tools and (when pnpm is
available) the desktop app's production npm dependencies, with their licences."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from check_licenses import REVIEWED, licence_of, runtime_packages

ROOT = Path(__file__).resolve().parents[1]

STATIC = [
    (
        "PaddleOCR PP-OCRv4/v5 models (detection, recognition)",
        "Apache-2.0",
        "https://github.com/PaddlePaddle/PaddleOCR",
    ),
    ("RapidOCR", "Apache-2.0", "https://github.com/RapidAI/RapidOCR"),
    ("PDFium (via pypdfium2)", "BSD-3-Clause", "https://pdfium.googlesource.com/pdfium/"),
    ("WinSW 2.12.0 (service wrapper)", "MIT", "https://github.com/winsw/winsw"),
    ("NSIS (installer runtime)", "zlib/libpng", "https://nsis.sourceforge.io/License"),
    ("Python 3.13 runtime", "PSF-2.0", "https://docs.python.org/3/license.html"),
    (
        "PyInstaller bootloader",
        "GPL-2.0 with bootloader exception (permits distribution of bundled apps)",
        "https://pyinstaller.org/en/stable/license.html",
    ),
]
LGPL_NOTE = (
    "psycopg and psycopg-binary are licensed under LGPL-3.0. They are shipped unmodified as separate files in the "
    "server folder and can be replaced by the user; their source is available at https://github.com/psycopg/psycopg."
)


def node_packages(app: str) -> list[tuple[str, str, str]]:
    pnpm = shutil.which("pnpm")
    if not pnpm or not (ROOT / "pnpm-lock.yaml").exists():
        return []
    res = subprocess.run(
        [pnpm, "licenses", "list", "--prod", "--json", "--filter", app],
        capture_output=True,
        text=True,
        cwd=ROOT,
        check=False,
    )
    if res.returncode != 0:
        return []
    out = []
    for lic, pkgs in json.loads(res.stdout or "{}").items():
        for p in pkgs:
            for v in p.get("versions", [p.get("version", "")]):
                out.append((f"{p['name']} {v}", lic, p.get("homepage") or ""))
    return sorted(out)


def main() -> int:
    lines = [
        "# Third-party notices",
        "",
        f"Generated {datetime.now(UTC):%Y-%m-%d} by `scripts/generate_notices.py`. Invoice Parser includes the "
        "following third-party software. Each is used under the licence shown.",
        "",
        "## Models, runtimes and tools",
        "",
        "| Component | Licence | Source |",
        "|---|---|---|",
        *[f"| {n} | {lic} | {src} |" for n, lic, src in STATIC],
        "",
        "## Python packages (server)",
        "",
        "| Package | Version | Licence |",
        "|---|---|---|",
    ]
    from importlib import metadata

    for name in runtime_packages():
        try:
            ver = metadata.version(name)
        except metadata.PackageNotFoundError:
            ver = "?"
        lines.append(f"| {name} | {ver} | {REVIEWED.get(name) or licence_of(name)} |")
    lines += ["", LGPL_NOTE, ""]
    node = node_packages("./apps/desktop")
    if node:
        lines += [
            "## Desktop app (npm, production dependencies)",
            "",
            "| Package | Licence | Homepage |",
            "|---|---|---|",
            *[f"| {n} | {lic} | {h} |" for n, lic, h in node],
            "",
        ]
    else:
        lines += ["## Desktop app", "", "npm dependency list not generated (pnpm not available at build time).", ""]
    capture = node_packages("./apps/capture-page")
    lines += ["## Phone capture page (npm, bundled into `capture.js`, served by the local API)", ""]
    if capture:
        lines += [
            "| Package | Licence | Homepage |",
            "|---|---|---|",
            *[f"| {n} | {lic} | {h} |" for n, lic, h in capture],
            "",
            "Its licence notice is kept at the end of `capture.js`.",
            "",
        ]
    else:
        lines += ["npm dependency list not generated (pnpm not available at build time).", ""]
    (ROOT / "THIRD_PARTY_NOTICES.md").write_text("\n".join(lines), encoding="utf-8")
    print(f"THIRD_PARTY_NOTICES.md: {len(lines)} lines")
    return 0


if __name__ == "__main__":
    sys.exit(main())
