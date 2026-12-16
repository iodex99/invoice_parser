# PyInstaller build of the firm-local server: one folder, four executables (api, worker, license agent, admin)
# sharing the same libraries.
#   pyinstaller --noconfirm --clean installer/windows/invoice_parser.spec
# Run from the repository root after `uv sync --group build` and `python scripts/fetch_models.py`.
# ruff: noqa
import os
from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files, collect_submodules

ROOT = Path(os.getcwd())
HERE = ROOT / "installer" / "windows"

models = [(str(p), "models/ocr") for p in (ROOT / "models" / "ocr").glob("*.onnx")]
models.append((str(ROOT / "models" / "ocr" / "manifest.json"), "models/ocr"))
if not any(p[0].endswith(".onnx") for p in models):
    raise SystemExit("OCR models missing: run scripts/fetch_models.py first")

datas = [
    *models,
    *[(str(p), "import templates") for p in (ROOT / "import templates").glob("*.xlsx")],
    *collect_data_files("tally_templates"),  # registry JSON
    *collect_data_files("local_api", include_py_files=True, subdir="migrations"),  # alembic reads files from disk
    *collect_data_files("local_api", subdir="capture_static"),  # the phone capture page
    *collect_data_files("license_agent"),  # keyring.json
    *collect_data_files("rapidocr_onnxruntime"),  # config.yaml + bundled detection/recognition models
    (str(ROOT / "THIRD_PARTY_NOTICES.md"), "."),
]
hidden = [
    *collect_submodules("local_api"),
    *collect_submodules("uvicorn"),
    "psycopg",
    "sqlalchemy.dialects.postgresql.psycopg",
    "sqlalchemy.dialects.sqlite",
    "_argon2_cffi_bindings._ffi",  # argon2-cffi's native bindings (argon2._ffi moved here)
]
excludes = ["tkinter", "matplotlib", "IPython", "pytest", "reportlab", "PyQt5", "PySide6"]

analyses = {}
for name, script in [
    ("invoice-parser-api", "entry_api.py"),
    ("invoice-parser-worker", "entry_worker.py"),
    ("invoice-parser-license-agent", "entry_license_agent.py"),
    ("invoice-parser-admin", "entry_admin.py"),
]:
    analyses[name] = Analysis(
        [str(HERE / script)],
        pathex=[str(ROOT)],
        datas=datas if name == "invoice-parser-api" else [],
        hiddenimports=hidden,
        excludes=excludes,
        noarchive=False,
    )

exes = []
for name, a in analyses.items():
    pyz = PYZ(a.pure)
    exes.append(
        EXE(
            pyz,
            a.scripts,
            [],
            exclude_binaries=True,
            name=name,
            console=True,
            icon=None,
            version=str(HERE / "version_info.txt") if (HERE / "version_info.txt").exists() else None,
            uac_admin=False,
        )
    )

collected = []
for a in analyses.values():
    collected += [a.binaries, a.datas]
coll = COLLECT(*exes, *collected, strip=False, upx=False, name="server")
