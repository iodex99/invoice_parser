"""Split the pages of one file into invoices.

A file can hold one invoice over several pages, many invoices, or the Original / Duplicate / Triplicate copies of one.
Each page is read on its own first, so a page is recognised by what it says wherever the layout prints it (TallyPrime
prints the invoice number under its label, not beside it).
"""

from __future__ import annotations

import logging
import re
from collections import Counter
from dataclasses import dataclass, field
from decimal import Decimal

from .models import FieldStatus
from .text import PageText

log = logging.getLogger(__name__)

_PAGE_INV_NO = re.compile(
    r"(?i)(invoice|bill|inv\.?|credit\s+note|debit\s+note)\s*(?:no|number|#)\.?\s*[:\-#]?\s*([A-Za-z0-9][A-Za-z0-9/\-_.]*\d[A-Za-z0-9/\-_.]*)"
)
_TITLE = re.compile(r"(?i)\b(tax\s+invoice|invoice|bill\s+of\s+supply|credit\s+note|debit\s+note)\b")
_CONTINUED = re.compile(r"(?i)\b(continued|contd\.?|page\s+\d+\s+of\s+\d+)\b")
_FIGURE = re.compile(r"\d[\d,./:-]*")
# A copy repeats the figures of the page it was made from. OCR misreads a few of them.
_COPY_OVERLAP = 0.97
_COPY_OVERLAP_OCR = 0.85
_MIN_FIGURES = 8


@dataclass
class PageGroup:
    """The pages of one invoice. ``copies`` repeat pages already in ``pages`` and are not read again."""

    pages: list[PageText]
    copies: list[PageText] = field(default_factory=list)

    @property
    def page_range(self) -> tuple[int, int]:
        idx = [p.index for p in (*self.pages, *self.copies)]
        return min(idx), max(idx)


@dataclass
class _PageFacts:
    number: str | None = None
    gstin: str | None = None  # supplier's, only when it passed its check digit
    total: Decimal | None = None
    has_items: bool = False
    has_title: bool = False
    continued: bool = False
    ocr: bool = False


def _facts(p: PageText) -> _PageFacts:
    from .extract import extract_document

    top = "\n".join(ln.text for ln in p.lines() if ln.y1 < 0.45)
    out = _PageFacts(has_title=bool(_TITLE.search(top)), ocr=p.source == "ocr")
    m = _PAGE_INV_NO.search(top)
    out.number = m.group(2).upper() if m else None
    try:
        inv = extract_document([p])
    except Exception:  # an unreadable page is still placed by its text; the caller records the failure
        log.exception("could not read page %s on its own", p.index)
    else:
        g = inv.supplier.gstin
        out.gstin = g.value if g.status == FieldStatus.OK else None
        out.total = inv.totals.grand_total.value
        out.has_items = bool(inv.items)
        if out.number is None and (out.gstin or out.total is not None) and inv.document.invoice_number.value:
            out.number = inv.document.invoice_number.value.upper()
    out.continued = bool(_CONTINUED.search(top)) and out.number is None
    return out


def _same_number(a: str, b: str, *, ocr: bool) -> bool:
    if a == b:
        return True
    # OCR takes "/" for "I", "l" or "1" on one page and not on the next
    return ocr and re.sub(r"[/IL|1]", "/", a) == re.sub(r"[/IL|1]", "/", b)


def _is_copy(p: PageText, of: PageText, *, same_number: bool) -> bool:
    """``same_number``: the invoice number was read on both. Otherwise every figure must agree: the rent bills of two
    months differ in little else than their number and date."""
    a, b = (Counter(_FIGURE.findall("\n".join(ln.text for ln in x.lines()))) for x in (p, of))
    most = max(a.total(), b.total())
    if most < _MIN_FIGURES:
        return False
    needed = _COPY_OVERLAP_OCR if "ocr" in (p.source, of.source) else _COPY_OVERLAP
    return (a & b).total() / most >= (needed if same_number else 1.0)


def segment_documents(pages: list[PageText], *, one_invoice: bool = False) -> list[PageGroup]:
    """Group the pages of one file by invoice.

    A page with an invoice title starts a new invoice when its number, or its supplier's GSTIN, differs from the
    current invoice's. When its number cannot be read, it does so when the current invoice already has its total and
    the page has items and a total of its own. Other pages belong to the invoice before them. A page with the same
    figures as one already in the invoice is a copy of it.

    ``one_invoice``: a reviewer said these pages belong together. They stay together; copies are still found.
    """
    if len(pages) <= 1:
        return [PageGroup(list(pages))] if pages else []
    groups: list[PageGroup] = []
    cur = _PageFacts()
    for p in pages:
        f = _facts(p)
        ocr = f.ocr or cur.ocr
        other_supplier = bool(f.gstin and cur.gstin and f.gstin != cur.gstin)
        if f.number and cur.number:
            differs = not _same_number(f.number, cur.number, ocr=ocr) or other_supplier
        elif f.number:
            # the current invoice's number was not readable: a second numbered page with a total is another invoice
            differs = other_supplier or cur.total is not None or not cur.has_items
        else:
            differs = other_supplier or (cur.total is not None and f.total is not None and f.has_items)
        # a following page of a copy has no number of its own; only a page that is a whole invoice must prove its number
        whole = f.has_items and f.total is not None and f.gstin is not None
        same_number = not differs and (f.number is not None or not whole) and cur.number is not None
        distinct = other_supplier or bool(f.number and cur.number and differs)
        if groups and not distinct and any(_is_copy(p, q, same_number=same_number) for q in groups[-1].pages):
            groups[-1].copies.append(p)
        elif not groups or (f.has_title and differs and not f.continued and not one_invoice):
            groups.append(PageGroup([p]))
            cur = f
        else:
            groups[-1].pages.append(p)
            cur.number, cur.gstin = cur.number or f.number, cur.gstin or f.gstin
            cur.total = cur.total if cur.total is not None else f.total
            cur.has_items, cur.ocr = cur.has_items or f.has_items, ocr
    return groups
