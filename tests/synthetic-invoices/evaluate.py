"""Score the extraction pipeline against golden results.

Usage:
    python tests/synthetic-invoices/evaluate.py DIR [--scans] [--json OUT] [--verbose]

Runs every *.pdf (or *.scan.png with --scans) in DIR through invoice_engine.pipeline.process_file and compares
key fields with DIR/<slug>.golden.json. Prints per-field accuracy; exits non-zero only on crashes.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from collections import Counter
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

from invoice_engine.models import ExtractedInvoice
from invoice_engine.pipeline import PipelineOptions, process_file

FIELDS = [
    "document_type",
    "invoice_number",
    "invoice_date",
    "supplier_gstin",
    "buyer_gstin",
    "supplier_name",
    "buyer_name",
    "item_count",
    "taxable_amount",
    "cgst",
    "sgst",
    "igst",
    "grand_total",
    "original_invoice_number",
    "supplier_address",
    "buyer_address",
]


def _dec(v: Any) -> Decimal | None:
    if v is None or v == "":
        return None
    return Decimal(str(v))


def actual_values(inv: ExtractedInvoice) -> dict[str, Any]:
    d, t = inv.document, inv.totals
    dt = d.invoice_date.effective
    return {
        "document_type": (d.document_type.effective.value if d.document_type.effective else None),
        "invoice_number": d.invoice_number.effective,
        "invoice_date": dt.isoformat() if isinstance(dt, date) else None,
        "supplier_gstin": inv.supplier.gstin.effective,
        "buyer_gstin": inv.buyer.gstin.effective,
        "supplier_name": inv.supplier.legal_name.effective,
        "buyer_name": inv.buyer.legal_name.effective,
        "item_count": len(inv.items),
        "taxable_amount": t.taxable_amount.effective,
        "cgst": t.cgst.effective,
        "sgst": t.sgst.effective,
        "igst": t.igst.effective,
        "grand_total": t.grand_total.effective,
        "original_invoice_number": d.original_invoice_number.effective,
        "supplier_address": list(inv.supplier.address_lines),
        "buyer_address": list(inv.buyer.address_lines),
    }


def compare(name: str, expected: Any, actual: Any) -> bool:
    if name in {"taxable_amount", "cgst", "sgst", "igst", "grand_total"}:
        e, a = _dec(expected), _dec(actual)
        if e == 0 and a is None:
            return True  # a zero tax that is simply not printed counts as correct
        return e is not None and a is not None and abs(e - a) <= Decimal("0.01")
    if name.endswith("_address"):
        # content-level comparison: OCR spacing around commas and dashes is cosmetic ("Pune,Maharashtra -411001")
        def norm(lines: Any) -> str:
            return re.sub(r"[^a-z0-9]", "", " ".join(lines or []).lower())

        return norm(expected) == norm(actual if isinstance(actual, list) else [])
    if name in {"supplier_name", "buyer_name"}:
        return bool(actual) and str(expected).lower().strip(" .") == str(actual).lower().strip(" .")
    return expected == actual


def evaluate(directory: Path, *, scans: bool = False, verbose: bool = False) -> dict[str, Any]:
    pattern = "*.scan.png" if scans else "*.pdf"
    files = sorted(directory.glob(pattern))
    hits: Counter[str] = Counter()
    totals: Counter[str] = Counter()
    failures: list[dict[str, Any]] = []
    seconds: list[float] = []
    opts = PipelineOptions(today=date(2026, 3, 31))
    for f in files:
        slug = f.name.split(".")[0]
        golden = json.loads((directory / f"{slug}.golden.json").read_text(encoding="utf-8"))
        t0 = time.perf_counter()
        res = process_file(f, options=opts)
        seconds.append(time.perf_counter() - t0)
        if not res.invoices:
            failures.append({"file": f.name, "error": "no invoice extracted", "inspection": res.inspection.status})
            for k in FIELDS:
                totals[k] += 1
            continue
        if len(res.invoices) != 1:
            failures.append({"file": f.name, "error": f"segmented into {len(res.invoices)} invoices"})
        act = actual_values(res.invoices[0])
        for k in FIELDS:
            exp = golden.get(k)
            if (k == "original_invoice_number" and exp is None) or (k.endswith("_address") and exp is None):
                continue
            totals[k] += 1
            if compare(k, exp, act[k]):
                hits[k] += 1
            else:
                failures.append({"file": f.name, "field": k, "expected": exp, "actual": str(act[k])})
        # line items: each expected item must be found in order with the same description, quantity, rate, value
        got = res.invoices[0].items
        for idx, exp_item in enumerate(golden.get("items", [])):
            totals["line_items"] += 1
            g = got[idx] if idx < len(got) else None
            ok = g is not None and (
                str(g.description.effective or "").strip().lower() == exp_item["description"].lower()
                and _dec(g.quantity.effective) == _dec(exp_item["quantity"])
                and _dec(g.rate.effective) == _dec(exp_item["rate"])
                and _dec(g.taxable_value.effective) == _dec(exp_item["taxable"])
            )
            if ok:
                hits["line_items"] += 1
            else:
                failures.append(
                    {
                        "file": f.name,
                        "field": f"item[{idx + 1}]",
                        "expected": exp_item,
                        "actual": None
                        if g is None
                        else {
                            "description": g.description.effective,
                            "quantity": str(g.quantity.effective),
                            "rate": str(g.rate.effective),
                            "taxable": str(g.taxable_value.effective),
                        },
                    }
                )
        if verbose:
            errs = [i for i in res.invoices[0].issues if i.severity == "error"]
            print(f"{f.name}: {len(errs)} error issues: {[i.code for i in errs]}")
    report = {
        "files": len(files),
        "mode": "scan" if scans else "digital",
        "field_accuracy": {k: round(hits[k] / totals[k], 4) for k in [*FIELDS, "line_items"] if totals[k]},
        "overall": round(sum(hits.values()) / max(1, sum(totals.values())), 4),
        "mean_seconds_per_file": round(sum(seconds) / max(1, len(seconds)), 3),
        "failures": failures,
    }
    return report


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("dir", type=Path)
    ap.add_argument("--scans", action="store_true")
    ap.add_argument("--json", type=Path)
    ap.add_argument("--verbose", action="store_true")
    a = ap.parse_args()
    rep = evaluate(a.dir, scans=a.scans, verbose=a.verbose)
    for k, v in rep["field_accuracy"].items():
        print(f"{k:28s} {v:7.2%}")
    print(f"{'OVERALL':28s} {rep['overall']:7.2%}   ({rep['files']} files, {rep['mean_seconds_per_file']} s/file)")
    for fl in rep["failures"][:60]:
        print("  FAIL", fl)
    if a.json:
        a.json.write_text(json.dumps(rep, indent=2, default=str), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
