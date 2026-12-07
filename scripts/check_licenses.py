"""Fail if a runtime (shipped) Python dependency is GPL or AGPL licensed, or has no declared licence.

Only the runtime closure is checked (``uv export --no-dev``); build and test tools are not shipped. LGPL is allowed
for unmodified, separately replaceable libraries and is listed in THIRD_PARTY_NOTICES.md.
"""

from __future__ import annotations

import re
import subprocess
import sys
from importlib import metadata

# Packages whose metadata is incomplete but whose licence was checked by hand (name -> licence, source).
REVIEWED = {
    "pypdfium2": "Apache-2.0 OR BSD-3-Clause (PDFium: BSD-3-Clause)",
    "pypdfium2-raw": "Apache-2.0 OR BSD-3-Clause (PDFium: BSD-3-Clause)",
}
DENY = re.compile(r"\b(A?GPL|GNU (Affero )?General Public)", re.I)
LGPL = re.compile(r"\bLGPL|Lesser General Public", re.I)


def runtime_packages() -> list[str]:
    out = subprocess.run(
        [
            "uv",
            "export",
            "--no-dev",
            "--all-packages",
            "--frozen",
            "--no-hashes",
            "--no-emit-workspace",
            "--format",
            "requirements-txt",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    names = []
    for line in out.splitlines():
        line = line.strip()
        if not line or line.startswith(("#", "-")):
            continue
        names.append(re.split(r"[=<>;\s\[]", line, maxsplit=1)[0])
    return sorted(set(names))


def licence_of(name: str) -> str:
    try:
        md = metadata.metadata(name)
    except metadata.PackageNotFoundError:
        return "NOT INSTALLED"
    expr = md.get("License-Expression")
    if expr:
        return expr
    classifiers = [c.split("::")[-1].strip() for c in md.get_all("Classifier") or [] if c.startswith("License ::")]
    lic = (md.get("License") or "").strip()
    if classifiers:
        return "; ".join(classifiers)
    return lic.splitlines()[0][:120] if lic else ""


def main() -> int:
    bad, lgpl, unknown = [], [], []
    for name in runtime_packages():
        lic = REVIEWED.get(name) or licence_of(name)
        # dual licences such as "MIT OR GPL" are fine when a permissive option exists
        permissive_option = re.search(r"\b(MIT|BSD|Apache|ISC|MPL|PSF|Python Software)", lic, re.I)
        if DENY.search(lic) and not LGPL.search(lic) and not (" OR " in lic and permissive_option):
            bad.append((name, lic))
        elif LGPL.search(lic):
            lgpl.append((name, lic))
        elif not lic or lic == "UNKNOWN":
            unknown.append(name)
        print(f"{name:32} {lic}")
    print()
    for name, lic in lgpl:
        print(f"LGPL (allowed, listed in THIRD_PARTY_NOTICES.md): {name}: {lic}")
    for name in unknown:
        print(f"UNKNOWN licence: {name}")
    for name, lic in bad:
        print(f"DENIED: {name}: {lic}")
    return 1 if bad or unknown else 0


if __name__ == "__main__":
    sys.exit(main())
