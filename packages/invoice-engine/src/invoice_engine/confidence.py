"""Field and document confidence, and review routing.

Confidence is evidence-based, not a model's self-reported probability: it combines how a value was obtained
(text layer, OCR, QR, derived, user), the OCR engine's character confidence where relevant, whether arithmetic
cross-checks confirm it, and the validation issues raised against it. Routing is conservative: a document can
skip manual review only when every critical field is strong and nothing was flagged.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any

from .models import ExtractedInvoice, FieldStatus, Method
from .models import Field as F

CRITICAL_FIELDS = [
    "document.document_type",
    "document.invoice_number",
    "document.invoice_date",
    "supplier.gstin",
    "supplier.legal_name",
    "buyer.legal_name",
    "totals.taxable_amount",
    "totals.grand_total",
]
TAX_FIELDS = ["totals.cgst", "totals.sgst", "totals.igst"]
LINE_FIELDS = {
    "description": "description",
    "hsn_sac": "HSN/SAC",
    "quantity": "quantity",
    "rate": "rate",
    "taxable_value": "amount",
}
# OCR confidence a value needs before a scanned invoice may skip review (the same bar as the critical fields).
OCR_STRONG = 0.9

_METHOD_BASE = {
    Method.USER: 1.0,
    Method.PDF_TEXT: 0.97,
    Method.QR: 0.97,
    Method.CONFIG: 0.95,
    Method.LEARNED: 0.92,
    Method.DERIVED: 0.90,
    Method.OCR: 0.95,
}


class Route(StrEnum):
    AUTO_READY = "auto_ready"  # every critical field strong, no warnings: may be approved in bulk
    NEEDS_REVIEW = "needs_review"
    BLOCKED = "blocked"  # errors that must be fixed before export


@dataclass
class DocumentScore:
    score: float
    route: Route
    field_scores: dict[str, float] = field(default_factory=dict)
    reasons: list[str] = field(default_factory=list)


def _get(inv: ExtractedInvoice, path: str) -> F[Any]:
    obj: Any = inv
    for part in path.split("."):
        obj = getattr(obj, part)
    return obj  # type: ignore[no-any-return]


def field_score(f: F[Any]) -> float:
    if f.user_value is not None:
        return 1.0
    if f.value is None:
        return 0.0
    if f.status == FieldStatus.INVALID:
        return 0.1
    if f.status == FieldStatus.CONFLICT:
        return 0.3
    ev = f.evidence
    base = _METHOD_BASE.get(ev.method, 0.8) if ev else 0.8
    if ev and ev.method == Method.OCR and ev.confidence is not None:
        base = min(base, 0.5 + 0.5 * float(ev.confidence))
    if f.status == FieldStatus.UNCERTAIN:
        base = min(base, 0.7)
    return round(base, 3)


def _weak_line_value(f: F[Any]) -> bool:
    """A line value a person should look at: doubted, unreadable, or read by OCR without enough confidence."""
    if f.user_value is not None:
        return False
    if f.status in (FieldStatus.UNCERTAIN, FieldStatus.CONFLICT, FieldStatus.INVALID):
        return True
    ev = f.evidence
    return bool(
        f.value is not None
        and ev
        and ev.method == Method.OCR
        and ev.confidence is not None
        and float(ev.confidence) < OCR_STRONG
    )


def weak_lines(inv: ExtractedInvoice) -> list[str]:
    """What to check on the item lines, one sentence per line. Good totals say nothing about a misread description,
    quantity or rate, and those go into Tally too."""
    items = inv.active_items
    scanned = any(
        f.evidence is not None and f.evidence.method == Method.OCR
        for it in items
        for f in (it.description, it.quantity, it.rate, it.taxable_value)
    )
    has = {n: any(getattr(it, n).effective is not None for it in items) for n in LINE_FIELDS}
    out = []
    for it in items:
        weak = [
            label
            for name, label in LINE_FIELDS.items()
            if _weak_line_value(getattr(it, name))
            # a scan that shows this column on other lines but not here most likely lost it
            or (scanned and has[name] and getattr(it, name).effective is None)
        ]
        if weak:
            out.append(f"Line {it.index}: check the {', '.join(weak)}.")
    return out


def score_document(inv: ExtractedInvoice, *, auto_threshold: float = 0.95) -> DocumentScore:
    scores: dict[str, float] = {}
    reasons: list[str] = []
    for path in CRITICAL_FIELDS:
        scores[path] = field_score(_get(inv, path))
    tax = {p: field_score(_get(inv, p)) for p in TAX_FIELDS if _get(inv, p).value is not None}
    scores.update(tax)
    if not tax:
        reasons.append("No GST amounts were found.")
    errors = [i for i in inv.issues if i.severity == "error"]
    warnings = [i for i in inv.issues if i.severity == "warning"]
    # issues pull down the fields they name
    for issue in errors + warnings:
        for fp in issue.fields:
            if fp in scores:
                scores[fp] = min(scores[fp], 0.2 if issue.severity == "error" else 0.6)
    doc = min(scores.values()) if scores else 0.0
    weak = [p for p, s in scores.items() if s < auto_threshold]
    lines = weak_lines(inv)
    if lines:
        doc = min(doc, 0.7)
    if errors:
        route = Route.BLOCKED
        reasons.extend(i.message for i in errors[:5])
        doc = min(doc, 0.3)
    elif warnings or weak or lines or (not inv.active_items and inv.totals.taxable_amount.value is None):
        route = Route.NEEDS_REVIEW
        reasons.extend(i.message for i in warnings[:5])
        reasons.extend(f"Low confidence: {p}" for p in weak[:5])
        reasons.extend(lines[:5])
    else:
        route = Route.AUTO_READY
    return DocumentScore(round(doc, 3), route, scores, reasons)
