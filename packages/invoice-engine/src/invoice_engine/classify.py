"""Company identification and voucher classification from the accounting company's point of view.

An invoice is a sale or a purchase only relative to whose books it is recorded in. The firm selects (or the
batch carries) the client company; this module decides whether that company is the document's supplier or
buyer, using an evidence hierarchy, and from that the accounting category.

Evidence, strongest first:
1. GSTIN exact match against the company's registrations;
2. PAN match (characters 3-12 of a GSTIN, or a printed PAN) - same legal entity, different registration;
3. normalised name match (legal name, trade name, configured aliases).

Weaker evidence never overrides stronger evidence; disagreement is reported for review, never resolved silently.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import StrEnum

from rapidfuzz import fuzz

from . import gstin as gstin_mod
from .models import DocumentType, ExtractedInvoice, Party


class VoucherCategory(StrEnum):
    SALES = "sales"
    PURCHASE = "purchase"
    CREDIT_NOTE = "credit_note"  # issued by the company to its customer (mirror of sales)
    DEBIT_NOTE = "debit_note"  # issued by the company to its supplier, or a supplier's credit note received


class Perspective(StrEnum):
    SUPPLIER = "supplier"
    BUYER = "buyer"


@dataclass
class CompanyProfile:
    name: str
    gstins: list[str] = field(default_factory=list)
    aliases: list[str] = field(default_factory=list)
    pans: list[str] = field(default_factory=list)
    state_code: str | None = None
    # How a credit note received from a supplier is recorded: as a Debit Note voucher (common practice)
    received_credit_note_as: VoucherCategory = VoucherCategory.DEBIT_NOTE

    def all_pans(self) -> set[str]:
        out = {p.upper() for p in self.pans}
        for g in self.gstins:
            chk = gstin_mod.validate(g)
            if chk.pan:
                out.add(chk.pan)
        return out


@dataclass
class Classification:
    category: VoucherCategory | None
    perspective: Perspective | None
    confidence: float
    evidence: list[str] = field(default_factory=list)
    needs_review: bool = False
    reason: str | None = None
    suggested_category: VoucherCategory | None = None
    counterparty: Party | None = None


_SUFFIXES = re.compile(
    r"\b(m/s|messrs|pvt|private|ltd|limited|llp|co|company|corporation|corp|inc|the|and|&|india|"
    r"enterprises?|traders?|industries)\b\.?"
)


def normalise_name(name: str) -> str:
    n = name.lower()
    n = re.sub(r"[^a-z0-9& ]+", " ", n)
    n = _SUFFIXES.sub(" ", n)
    return re.sub(r"\s+", " ", n).strip()


def _name_score(party: Party, company: CompanyProfile) -> float:
    names = [x for x in (party.legal_name.effective, party.trade_name.effective) if x]
    targets = [company.name, *company.aliases]
    best = 0.0
    for n in names:
        nn = normalise_name(str(n))
        if not nn:
            continue
        for t in targets:
            tt = normalise_name(t)
            if not tt:
                continue
            best = max(best, fuzz.token_set_ratio(nn, tt) / 100.0, fuzz.ratio(nn, tt) / 100.0)
    return best


def _party_pan(party: Party) -> str | None:
    g = party.gstin.effective
    if g:
        chk = gstin_mod.validate(str(g))
        if chk.valid and chk.pan:
            return chk.pan
    p = party.pan.effective
    return str(p).upper() if p else None


def identify_role(
    inv: ExtractedInvoice, company: CompanyProfile
) -> tuple[Perspective | None, float, list[str], str | None]:
    """Decide whether the company is the supplier or the buyer. Returns (perspective, confidence, evidence, conflict)."""
    gstins = {g.upper() for g in company.gstins}
    pans = company.all_pans()
    evidence: list[str] = []
    sup_g = str(inv.supplier.gstin.effective or "").upper()
    buy_g = str(inv.buyer.gstin.effective or "").upper()

    sup_gst, buy_gst = sup_g in gstins, buy_g in gstins
    if sup_gst and buy_gst:
        return None, 0.0, ["company GSTIN appears as both supplier and buyer"], "same_gstin_both_sides"
    if sup_gst:
        evidence.append(f"supplier GSTIN {sup_g} is the company's registration")
        return Perspective.SUPPLIER, 0.99, evidence, None
    if buy_gst:
        evidence.append(f"buyer GSTIN {buy_g} is the company's registration")
        return Perspective.BUYER, 0.99, evidence, None

    sup_pan, buy_pan = _party_pan(inv.supplier), _party_pan(inv.buyer)
    sup_p, buy_p = bool(sup_pan and sup_pan in pans), bool(buy_pan and buy_pan in pans)
    if sup_p and buy_p:
        # stock transfer between two registrations of the same entity: needs a human decision
        return None, 0.0, ["company PAN appears on both sides (inter-branch transfer?)"], "same_pan_both_sides"
    if sup_p:
        evidence.append(f"supplier PAN {sup_pan} belongs to the company (different GST registration)")
        return Perspective.SUPPLIER, 0.90, evidence, None
    if buy_p:
        evidence.append(f"buyer PAN {buy_pan} belongs to the company (different GST registration)")
        return Perspective.BUYER, 0.90, evidence, None

    s_name, b_name = _name_score(inv.supplier, company), _name_score(inv.buyer, company)
    if max(s_name, b_name) >= 0.90 and abs(s_name - b_name) >= 0.15:
        if s_name > b_name:
            evidence.append(f"supplier name matches the company name ({s_name:.0%})")
            return Perspective.SUPPLIER, 0.75, evidence, None
        evidence.append(f"buyer name matches the company name ({b_name:.0%})")
        return Perspective.BUYER, 0.75, evidence, None
    # If the document has a GSTIN on one side that is not ours, and the other side has no GSTIN at all,
    # the company is most likely the unregistered-looking side only when names do not say otherwise.
    return None, 0.0, ["no GSTIN, PAN or name evidence links this document to the company"], "company_not_found"


_SALE_LIKE = {
    DocumentType.TAX_INVOICE,
    DocumentType.INVOICE,
    DocumentType.BILL_OF_SUPPLY,
    DocumentType.EXPORT_INVOICE,
}


_NOT_A_BILL = {
    DocumentType.PROFORMA: "a proforma invoice",
    DocumentType.QUOTATION: "a quotation",
    DocumentType.PURCHASE_ORDER: "a purchase order",
    DocumentType.SALES_ORDER: "a sales order",
    DocumentType.DELIVERY_CHALLAN: "a delivery challan",
    DocumentType.STATEMENT: "a statement of account",
    DocumentType.PAYMENT_RECEIPT: "a payment receipt",
}


def _not_a_bill(dtype: DocumentType) -> str:
    """Why a document is left out of the export, in plain words."""
    what = _NOT_A_BILL.get(dtype)
    if what is None:
        return "No invoice was found in this file; it is left out of the export."
    return f"This looks like {what}, not a bill to enter in Tally; it is left out of the export."


def classify(inv: ExtractedInvoice, company: CompanyProfile) -> Classification:
    dtype = inv.document.document_type.effective or DocumentType.UNKNOWN
    if isinstance(dtype, str) and not isinstance(dtype, DocumentType):
        dtype = DocumentType(dtype)
    if not dtype.is_voucher_candidate:
        return Classification(
            None,
            None,
            0.0,
            [f"document type: {dtype.value}"],
            needs_review=True,
            reason=_not_a_bill(dtype),
        )
    if inv.document.cancelled.effective:
        return Classification(
            None,
            None,
            0.0,
            ["document is marked cancelled"],
            needs_review=True,
            reason="The document is marked CANCELLED; it is excluded from export.",
        )
    perspective, conf, evidence, conflict = identify_role(inv, company)
    if perspective is None:
        return Classification(None, None, 0.0, evidence, needs_review=True, reason=_CONFLICT_TEXT.get(conflict or ""))
    counter = inv.buyer if perspective == Perspective.SUPPLIER else inv.supplier
    review = conf < 0.9
    if dtype in _SALE_LIKE:
        cat = VoucherCategory.SALES if perspective == Perspective.SUPPLIER else VoucherCategory.PURCHASE
        return Classification(
            cat,
            perspective,
            conf,
            evidence,
            needs_review=review,
            counterparty=counter,
            reason="Matched on name only; confirm the company." if review else None,
        )
    if dtype == DocumentType.CREDIT_NOTE:
        cat = VoucherCategory.CREDIT_NOTE if perspective == Perspective.SUPPLIER else company.received_credit_note_as
        evidence.append(
            "credit note issued by the company"
            if perspective == Perspective.SUPPLIER
            else f"credit note received from a supplier, recorded as {cat.value.replace('_', ' ')}"
        )
        return Classification(cat, perspective, conf, evidence, needs_review=review, counterparty=counter)
    if dtype == DocumentType.DEBIT_NOTE:
        # Supplementary invoices (upward revisions) are recorded differently by different firms; do not guess.
        suggested = VoucherCategory.SALES if perspective == Perspective.SUPPLIER else VoucherCategory.PURCHASE
        return Classification(
            None,
            perspective,
            conf,
            evidence,
            needs_review=True,
            counterparty=counter,
            suggested_category=suggested,
            reason="Debit notes are recorded differently by different firms. Choose the voucher type before export.",
        )
    return Classification(None, perspective, conf, evidence, needs_review=True, reason="Unsupported document type.")


_CONFLICT_TEXT = {
    "same_gstin_both_sides": "The company's GSTIN appears as both supplier and buyer. Check the document.",
    "same_pan_both_sides": "Both parties belong to the company (same PAN). Inter-branch transfers need a manual decision.",
    "company_not_found": "This document does not mention the selected company's GSTIN, PAN or name. "
    "It may belong to another client.",
}
