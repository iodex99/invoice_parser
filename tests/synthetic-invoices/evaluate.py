"""Score the extraction pipeline against golden results.

Usage:
    python tests/synthetic-invoices/evaluate.py DIR [--scans] [--json OUT] [--verbose]

Runs every *.pdf (or every *.scan.<png|jpg|...> image with --scans) in DIR through
invoice_engine.pipeline.process_file and compares key fields with DIR/<slug>.golden.json. Prints per-field accuracy,
how many misses were a missing value (flagged for review) versus a wrong value, and the dangerous case: a wrong value
marked OK, or a document routed auto-ready while holding a wrong value. Exits non-zero only on crashes.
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

from invoice_engine.confidence import score_document
from invoice_engine.models import ExtractedInvoice, FieldStatus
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


# where each scored field lives, to read the status the engine gave it
STATUS_PATH = {
    "document_type": "document.document_type",
    "invoice_number": "document.invoice_number",
    "invoice_date": "document.invoice_date",
    "supplier_gstin": "supplier.gstin",
    "buyer_gstin": "buyer.gstin",
    "supplier_name": "supplier.legal_name",
    "buyer_name": "buyer.legal_name",
    "taxable_amount": "totals.taxable_amount",
    "cgst": "totals.cgst",
    "sgst": "totals.sgst",
    "igst": "totals.igst",
    "grand_total": "totals.grand_total",
    "original_invoice_number": "document.original_invoice_number",
}


def field_status(inv: ExtractedInvoice, name: str) -> str | None:
    path = STATUS_PATH.get(name)
    if path is None:
        return None
    obj: Any = inv
    for part in path.split("."):
        obj = getattr(obj, part)
    return str(obj.status.value)


def _empty(v: Any) -> bool:
    return v is None or v == "" or v == [] or v == "None"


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
    files = sorted(directory.glob("*.scan.*") if scans else directory.glob("*.pdf"))
    hits: Counter[str] = Counter()
    totals: Counter[str] = Counter()
    missing: Counter[str] = Counter()
    wrong: Counter[str] = Counter()
    routes: Counter[str] = Counter()
    confidently_wrong: list[dict[str, Any]] = []
    silent: list[str] = []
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
            routes["nothing read"] += 1
            for k in FIELDS:
                totals[k] += 1
                missing[k] += 1
            continue
        if len(res.invoices) != 1:
            failures.append({"file": f.name, "error": f"segmented into {len(res.invoices)} invoices"})
        inv0 = res.invoices[0]
        route = score_document(inv0).route.value
        routes[route] += 1
        doc_wrong = False
        act = actual_values(inv0)
        for k in FIELDS:
            exp = golden.get(k)
            if (k == "original_invoice_number" and exp is None) or (k.endswith("_address") and exp is None):
                continue
            totals[k] += 1
            if compare(k, exp, act[k]):
                hits[k] += 1
            elif _empty(act[k]) or (k in {"cgst", "sgst", "igst"} and act[k] is None):
                missing[k] += 1
                failures.append({"file": f.name, "field": k, "expected": exp, "actual": None})
            else:
                wrong[k] += 1
                doc_wrong = True
                st = field_status(inv0, k)
                if st in {FieldStatus.OK.value, None} and k not in {"item_count"} and not k.endswith("_address"):
                    confidently_wrong.append({"file": f.name, "field": k, "expected": exp, "actual": str(act[k])})
                failures.append({"file": f.name, "field": k, "expected": exp, "actual": str(act[k]), "status": st})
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
                if g is None:
                    missing["line_items"] += 1
                else:
                    wrong["line_items"] += 1
                    doc_wrong = True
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
        if doc_wrong and route == "auto_ready":
            silent.append(f.name)
        if verbose:
            errs = [i for i in res.invoices[0].issues if i.severity == "error"]
            print(f"{f.name}: {len(errs)} error issues: {[i.code for i in errs]}")
    report = {
        "files": len(files),
        "mode": "scan" if scans else "digital",
        "field_accuracy": {k: round(hits[k] / totals[k], 4) for k in [*FIELDS, "line_items"] if totals[k]},
        "overall": round(sum(hits.values()) / max(1, sum(totals.values())), 4),
        "missing": sum(missing.values()),
        "wrong": sum(wrong.values()),
        "wrong_by_field": dict(wrong),
        "routes": dict(routes),
        "confidently_wrong": confidently_wrong,
        "auto_ready_with_wrong_value": silent,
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
    print(f"misses: {rep['missing']} missing (left for review), {rep['wrong']} wrong value")
    print(f"routes: {rep['routes']}")
    print(f"wrong value marked OK: {len(rep['confidently_wrong'])}")
    print(
        f"auto-ready with a wrong value: {len(rep['auto_ready_with_wrong_value'])} {rep['auto_ready_with_wrong_value']}"
    )
    for fl in rep["failures"][:60]:
        print("  FAIL", fl)
    if a.json:
        a.json.write_text(json.dumps(rep, indent=2, default=str), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
