"""Document type identification from title wording and structural evidence."""

from __future__ import annotations

import re

from .models import DocumentType

# Invoices routinely cite other documents in their header ("PO No.", "Delivery Challan No:", "Quotation Ref:",
# "Against Proforma Invoice No."). A phrase followed by such a field marker names a referenced document, not this
# one, so it must not count as the title. Credit/debit notes and bills of supply are not filtered: "Credit Note No"
# labels the document's own number.
_REF = r"(?![ \t]*(?:invoice[ \t]*)?(?:[:#]|[.:]?[ \t]*(?:no|number|num|ref|reference|date|dt|dated)\b))"

# Ordered: more specific phrases first. Each entry: (pattern, type, weight).
_TITLE_RULES: list[tuple[re.Pattern[str], DocumentType, int]] = [
    (re.compile(r"\bpro[\s-]?forma(?:\s*invoice)?\b" + _REF, re.I), DocumentType.PROFORMA, 10),
    (re.compile(r"\b(quotation|quote|estimate)\b" + _REF, re.I), DocumentType.QUOTATION, 8),
    (re.compile(r"\bpurchase\s+order\b" + _REF, re.I), DocumentType.PURCHASE_ORDER, 7),
    (re.compile(r"(?:\bsales\s+order\b|\border\s+confirmation\b)" + _REF, re.I), DocumentType.SALES_ORDER, 7),
    # "Tax Invoice cum Delivery Challan" is an invoice that also serves as the challan
    (re.compile(r"\btax\s*invoice[\s-]*cum\b", re.I), DocumentType.TAX_INVOICE, 9),
    (re.compile(r"\binvoice[\s-]*cum\b", re.I), DocumentType.INVOICE, 9),
    (re.compile(r"(?:\bdelivery\s*challan\b|\bchallan\b)" + _REF, re.I), DocumentType.DELIVERY_CHALLAN, 7),
    (
        re.compile(r"\bstatement\s+of\s+account\b|\baccount\s+statement\b|\bledger\s+statement\b", re.I),
        DocumentType.STATEMENT,
        8,
    ),
    (
        re.compile(r"(?:\b(payment\s+)?receipt\s+voucher\b|\bpayment\s+receipt\b|\bmoney\s+receipt\b)" + _REF, re.I),
        DocumentType.PAYMENT_RECEIPT,
        8,
    ),
    (re.compile(r"\bcredit\s*note\b", re.I), DocumentType.CREDIT_NOTE, 9),
    (re.compile(r"\bdebit\s*note\b", re.I), DocumentType.DEBIT_NOTE, 9),
    (re.compile(r"\bbill\s*of\s*supply\b", re.I), DocumentType.BILL_OF_SUPPLY, 9),
    (re.compile(r"\bexport\s+invoice\b|\bsupply\s+meant\s+for\s+export\b", re.I), DocumentType.EXPORT_INVOICE, 9),
    (re.compile(r"\btax\s*invoice\b|\bgst\s*invoice\b|\be-?invoice\b", re.I), DocumentType.TAX_INVOICE, 8),
    (re.compile(r"\b(invoice|bill)\b", re.I), DocumentType.INVOICE, 3),
]

_CANCELLED = re.compile(r"\b(cancelled|canceled|void)\b", re.I)
_COPY = re.compile(
    r"\b(original\s+for\s+(recipient|buyer)|duplicate\s+for\s+(transporter|supplier)|triplicate\s+for\s+supplier|"
    r"duplicate\s+copy|office\s+copy|extra\s+copy)\b",
    re.I,
)


def classify_title(title_text: str, body_text: str) -> tuple[DocumentType, int, str | None]:
    """Return (type, weight, matched phrase). ``title_text`` is the top part of the first page."""
    best: tuple[DocumentType, int, str | None] = (DocumentType.UNKNOWN, 0, None)
    for pattern, dtype, weight in _TITLE_RULES:
        m = pattern.search(title_text)
        if m and weight > best[1]:
            best = (dtype, weight + 2, m.group(0))
    if best[0] in (DocumentType.UNKNOWN, DocumentType.INVOICE):
        for pattern, dtype, weight in _TITLE_RULES:
            m = pattern.search(body_text)
            if m and weight > best[1] and dtype not in (DocumentType.PURCHASE_ORDER,):
                best = (dtype, weight - 2, m.group(0))
    return best


def detect_cancelled(title_text: str) -> bool:
    return bool(_CANCELLED.search(title_text))


def detect_copy_marking(text: str) -> str | None:
    m = _COPY.search(text)
    return m.group(0) if m else None
