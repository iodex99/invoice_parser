"""Fetch the offline OCR models listed in models/ocr/manifest.json and verify their SHA-256.

Build-time only (developer machines, CI, installer builds). The installed application never downloads models.

    python scripts/fetch_models.py [--dest models/ocr] [--check]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "models" / "ocr" / "manifest.json"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dest", type=Path, default=MANIFEST.parent)
    ap.add_argument("--check", action="store_true", help="only verify files already present")
    a = ap.parse_args()
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    ok = True
    for m in manifest["models"]:
        target = a.dest / m["file"]
        if target.exists() and sha256(target) == m["sha256"]:
            print(f"ok       {m['file']}")
            continue
        if a.check:
            print(f"MISSING  {m['file']}" if not target.exists() else f"BAD HASH {m['file']}")
            ok = False
            continue
        if not m["url"].startswith("https://"):
            raise SystemExit(f"refusing non-https URL for {m['file']}")
        tmp = target.with_suffix(".part")
        print(f"fetching {m['file']} ...")
        with urllib.request.urlopen(m["url"], timeout=120) as resp, tmp.open("wb") as out:
            while chunk := resp.read(1 << 20):
                out.write(chunk)
        digest = sha256(tmp)
        if digest != m["sha256"]:
            tmp.unlink()
            print(f"BAD HASH {m['file']}: got {digest}")
            ok = False
            continue
        tmp.replace(target)
        print(f"ok       {m['file']}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
