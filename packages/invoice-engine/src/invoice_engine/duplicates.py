"""Duplicate detection at three levels.

* exact: the same file bytes (SHA-256);
* visual: a different file of the same page (re-scan, re-saved PDF, phone photo of a printout), by perceptual
  hash distance of the first page. Not when both were read with different invoice numbers and different totals:
  bills printed from one template look alike at that resolution;
* accounting: a different document carrying the same supplier + invoice number in the same financial year (the
  same bill uploaded twice, or the original and a duplicate copy). Same total and date make it near-certain.

Detection never deletes anything. Matches are shown to the reviewer, who keeps one and marks the other as a
duplicate; exports skip documents marked duplicate.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from enum import StrEnum

from .dates import financial_year
from .imaging import hamming


class DuplicateKind(StrEnum):
    EXACT_FILE = "exact_file"
    VISUAL = "visual"
    ACCOUNTING = "accounting"


@dataclass(frozen=True)
class Fingerprint:
    doc_id: str
    company_id: str | None
    sha256: str
    first_page_hash: str | None
    supplier_key: str | None  # GSTIN, or normalised supplier name when unregistered
    invoice_no_key: str | None
    invoice_date: date | None
    grand_total: Decimal | None
    # Position of this invoice within its file: one multi-invoice PDF yields several documents with the same SHA-256.
    part_index: int = 0


@dataclass(frozen=True)
class DuplicateMatch:
    kind: DuplicateKind
    other_id: str
    score: float
    detail: str


def invoice_no_key(number: str | None) -> str | None:
    """Normalise an invoice number for matching: case, separators and leading zeros of numeric parts ignored."""
    if not number:
        return None
    parts = re.findall(r"[A-Za-z]+|\d+", number.upper())
    norm = "-".join(p.lstrip("0") or "0" if p.isdigit() else p for p in parts)
    return norm or None


def supplier_key(gstin: str | None, name: str | None) -> str | None:
    if gstin:
        return gstin.upper()
    if name:
        return "NAME:" + re.sub(r"[^a-z0-9]", "", name.lower())
    return None


VISUAL_MAX_DISTANCE = 12  # of 256 bits in a 16x16 average hash


def _read_as_different_invoices(a: Fingerprint, b: Fingerprint) -> bool:
    return (
        a.invoice_no_key is not None
        and b.invoice_no_key is not None
        and a.invoice_no_key != b.invoice_no_key
        and a.grand_total is not None
        and b.grand_total is not None
        and a.grand_total != b.grand_total
    )


def find_duplicates(new: Fingerprint, candidates: list[Fingerprint]) -> list[DuplicateMatch]:
    out: list[DuplicateMatch] = []
    for c in candidates:
        if c.doc_id == new.doc_id:
            continue
        if c.sha256 == new.sha256 and c.part_index == new.part_index:  # other parts of one file are other invoices
            out.append(DuplicateMatch(DuplicateKind.EXACT_FILE, c.doc_id, 1.0, "Identical file already uploaded."))
            continue
        if (
            new.company_id == c.company_id
            and new.supplier_key
            and new.supplier_key == c.supplier_key
            and new.invoice_no_key
            and new.invoice_no_key == c.invoice_no_key
            and (
                new.invoice_date is None
                or c.invoice_date is None
                or financial_year(new.invoice_date) == financial_year(c.invoice_date)
            )
        ):
            same_total = new.grand_total is not None and new.grand_total == c.grand_total
            same_date = new.invoice_date is not None and new.invoice_date == c.invoice_date
            score = 0.99 if (same_total and same_date) else 0.9 if (same_total or same_date) else 0.75
            detail = "Same supplier and invoice number"
            if same_total and same_date:
                detail += ", same date and total."
            elif not same_total and new.grand_total is not None and c.grand_total is not None:
                detail += f", but totals differ ({c.grand_total} vs {new.grand_total}) - possibly a revised invoice."
            else:
                detail += "."
            out.append(DuplicateMatch(DuplicateKind.ACCOUNTING, c.doc_id, score, detail))
            continue
        if _read_as_different_invoices(new, c):
            # Same print template (a supplier's own Tally layout) looks alike at 16x16; numbers and totals were read
            # and both differ, so this is another bill, not a re-scan. A re-scan whose number OCR misread keeps its total.
            continue
        if new.first_page_hash and c.first_page_hash and len(new.first_page_hash) == len(c.first_page_hash):
            d = hamming(new.first_page_hash, c.first_page_hash)
            if d <= VISUAL_MAX_DISTANCE:
                out.append(
                    DuplicateMatch(DuplicateKind.VISUAL, c.doc_id, round(1 - d / 256, 3), "First page looks the same.")
                )
    return sorted(out, key=lambda m: -m.score)
