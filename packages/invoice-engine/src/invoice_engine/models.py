"""Normalised invoice data model.

Every extracted value is wrapped in :class:`Field`, which keeps the raw text, the normalised value,
how it was obtained, where on which page it came from, its validation status and any user correction.
Monetary values are always :class:`decimal.Decimal`; binary floats are never used for money.
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from enum import StrEnum
from typing import Any, Generic, TypeVar

from pydantic import BaseModel, ConfigDict
from pydantic import Field as PField

T = TypeVar("T")


class Method(StrEnum):
    PDF_TEXT = "pdf_text"  # embedded text layer of a digital PDF
    OCR = "ocr"  # local OCR
    QR = "qr"  # e-invoice signed QR payload decoded locally
    DERIVED = "derived"  # computed during validation (e.g. taxable = qty x rate)
    LEARNED = "learned"  # applied from a firm-local learned rule
    CONFIG = "config"  # from company configuration
    USER = "user"  # entered or corrected by a user


class FieldStatus(StrEnum):
    OK = "ok"  # present and passed every applicable check
    UNCERTAIN = "uncertain"  # present, but weak evidence or low OCR confidence
    MISSING = "missing"
    INVALID = "invalid"  # present but fails a validation rule (bad checksum, impossible date ...)
    CONFLICT = "conflict"  # several different candidate values found
    CORRECTED = "corrected"  # user-corrected


class BBox(BaseModel):
    """Bounding box in page-relative coordinates (0..1, origin top-left)."""

    model_config = ConfigDict(frozen=True)
    x0: float
    y0: float
    x1: float
    y1: float

    def union(self, other: BBox) -> BBox:
        return BBox(
            x0=min(self.x0, other.x0), y0=min(self.y0, other.y0), x1=max(self.x1, other.x1), y1=max(self.y1, other.y1)
        )


class Evidence(BaseModel):
    method: Method
    page: int | None = None  # 0-based page index within the document
    bbox: BBox | None = None
    confidence: float | None = None  # engine-reported confidence 0..1 (OCR/text); not a calibrated probability
    raw_text: str | None = None
    rule: str | None = None  # name of the extraction rule / label that produced it


class Field(BaseModel, Generic[T]):
    value: T | None = None
    raw: str | None = None
    evidence: Evidence | None = None
    status: FieldStatus = FieldStatus.MISSING
    messages: list[str] = PField(default_factory=list)
    candidates: list[Any] = PField(default_factory=list)  # alternative values seen (for CONFLICT)
    user_value: T | None = None

    @property
    def effective(self) -> T | None:
        return self.user_value if self.user_value is not None else self.value

    @property
    def is_derived(self) -> bool:
        return self.evidence is not None and self.evidence.method == Method.DERIVED

    @classmethod
    def found(
        cls,
        value: T,
        raw: str | None,
        method: Method,
        *,
        page: int | None = None,
        bbox: BBox | None = None,
        confidence: float | None = None,
        rule: str | None = None,
        status: FieldStatus = FieldStatus.OK,
    ) -> Field[T]:
        return cls(
            value=value,
            raw=raw,
            status=status,
            evidence=Evidence(method=method, page=page, bbox=bbox, confidence=confidence, raw_text=raw, rule=rule),
        )


class DocumentType(StrEnum):
    TAX_INVOICE = "tax_invoice"
    INVOICE = "invoice"  # generic commercial invoice without "tax invoice" wording
    BILL_OF_SUPPLY = "bill_of_supply"
    CREDIT_NOTE = "credit_note"
    DEBIT_NOTE = "debit_note"
    EXPORT_INVOICE = "export_invoice"
    PROFORMA = "proforma_invoice"
    QUOTATION = "quotation"
    PURCHASE_ORDER = "purchase_order"
    SALES_ORDER = "sales_order"
    DELIVERY_CHALLAN = "delivery_challan"
    STATEMENT = "statement"
    PAYMENT_RECEIPT = "payment_receipt"
    UNKNOWN = "unknown"

    @property
    def is_voucher_candidate(self) -> bool:
        return self in {
            DocumentType.TAX_INVOICE,
            DocumentType.INVOICE,
            DocumentType.BILL_OF_SUPPLY,
            DocumentType.CREDIT_NOTE,
            DocumentType.DEBIT_NOTE,
            DocumentType.EXPORT_INVOICE,
        }


class Party(BaseModel):
    legal_name: Field[str] = PField(default_factory=Field)
    trade_name: Field[str] = PField(default_factory=Field)
    gstin: Field[str] = PField(default_factory=Field)
    pan: Field[str] = PField(default_factory=Field)
    address_lines: list[str] = PField(default_factory=list)
    address_evidence: Evidence | None = None
    shipping_address_lines: list[str] = PField(default_factory=list)
    state: Field[str] = PField(default_factory=Field)
    state_code: Field[str] = PField(default_factory=Field)
    pincode: Field[str] = PField(default_factory=Field)
    country: Field[str] = PField(default_factory=Field)
    phone: Field[str] = PField(default_factory=Field)
    email: Field[str] = PField(default_factory=Field)
    bank_account: Field[str] = PField(default_factory=Field)
    bank_ifsc: Field[str] = PField(default_factory=Field)


class LineItem(BaseModel):
    index: int
    description: Field[str] = PField(default_factory=Field)
    product_code: Field[str] = PField(default_factory=Field)
    hsn_sac: Field[str] = PField(default_factory=Field)
    quantity: Field[Decimal] = PField(default_factory=Field)
    uom: Field[str] = PField(default_factory=Field)
    rate: Field[Decimal] = PField(default_factory=Field)
    gross_amount: Field[Decimal] = PField(default_factory=Field)
    discount: Field[Decimal] = PField(default_factory=Field)
    taxable_value: Field[Decimal] = PField(default_factory=Field)
    gst_rate: Field[Decimal] = PField(default_factory=Field)
    cgst: Field[Decimal] = PField(default_factory=Field)
    sgst: Field[Decimal] = PField(default_factory=Field)
    utgst: Field[Decimal] = PField(default_factory=Field)
    igst: Field[Decimal] = PField(default_factory=Field)
    cess: Field[Decimal] = PField(default_factory=Field)
    line_total: Field[Decimal] = PField(default_factory=Field)
    page: int | None = None
    bbox: BBox | None = None
    # Reviewer changes to the list of lines. A removed line keeps its values and evidence (so the change can be
    # undone and audited) but is ignored by checks and exports. An added line has user values only, no evidence.
    removed: bool = False
    added_by_user: bool = False


class Totals(BaseModel):
    subtotal: Field[Decimal] = PField(default_factory=Field)
    gross_amount: Field[Decimal] = PField(default_factory=Field)
    total_discount: Field[Decimal] = PField(default_factory=Field)
    taxable_amount: Field[Decimal] = PField(default_factory=Field)
    cgst: Field[Decimal] = PField(default_factory=Field)
    sgst: Field[Decimal] = PField(default_factory=Field)
    utgst: Field[Decimal] = PField(default_factory=Field)
    igst: Field[Decimal] = PField(default_factory=Field)
    cess: Field[Decimal] = PField(default_factory=Field)
    freight: Field[Decimal] = PField(default_factory=Field)
    packing: Field[Decimal] = PField(default_factory=Field)
    other_charges: Field[Decimal] = PField(default_factory=Field)
    tds: Field[Decimal] = PField(default_factory=Field)
    tcs: Field[Decimal] = PField(default_factory=Field)
    round_off: Field[Decimal] = PField(default_factory=Field)
    grand_total: Field[Decimal] = PField(default_factory=Field)
    amount_in_words: Field[str] = PField(default_factory=Field)
    amount_in_words_value: Field[Decimal] = PField(default_factory=Field)
    advance_received: Field[Decimal] = PField(default_factory=Field)
    amount_paid: Field[Decimal] = PField(default_factory=Field)
    outstanding: Field[Decimal] = PField(default_factory=Field)


class TaxSummaryRow(BaseModel):
    """One row of an invoice's HSN/rate-wise tax summary table."""

    hsn_sac: str | None = None
    rate: Decimal | None = None
    taxable_value: Decimal | None = None
    cgst: Decimal | None = None
    sgst: Decimal | None = None
    igst: Decimal | None = None
    cess: Decimal | None = None


class DocumentInfo(BaseModel):
    document_type: Field[DocumentType] = PField(default_factory=Field)
    invoice_number: Field[str] = PField(default_factory=Field)
    invoice_date: Field[date] = PField(default_factory=Field)
    due_date: Field[date] = PField(default_factory=Field)
    reference_number: Field[str] = PField(default_factory=Field)
    po_number: Field[str] = PField(default_factory=Field)
    po_date: Field[date] = PField(default_factory=Field)
    sales_order_number: Field[str] = PField(default_factory=Field)
    challan_number: Field[str] = PField(default_factory=Field)
    eway_bill_number: Field[str] = PField(default_factory=Field)
    irn: Field[str] = PField(default_factory=Field)
    ack_number: Field[str] = PField(default_factory=Field)
    ack_date: Field[date] = PField(default_factory=Field)
    original_invoice_number: Field[str] = PField(default_factory=Field)
    original_invoice_date: Field[date] = PField(default_factory=Field)
    note_reason: Field[str] = PField(default_factory=Field)
    currency: Field[str] = PField(default_factory=Field)
    exchange_rate: Field[Decimal] = PField(default_factory=Field)
    place_of_supply: Field[str] = PField(default_factory=Field)
    place_of_supply_code: Field[str] = PField(default_factory=Field)
    reverse_charge: Field[bool] = PField(default_factory=Field)
    copy_marking: Field[str] = PField(default_factory=Field)  # "Original for recipient", "Duplicate" ...
    cancelled: Field[bool] = PField(default_factory=Field)


class Issue(BaseModel):
    """A validation finding. ``severity=error`` blocks export; ``warning`` requires review."""

    code: str
    severity: str  # "error" | "warning" | "info"
    message: str
    fields: list[str] = PField(default_factory=list)
    expected: str | None = None
    actual: str | None = None


class ExtractedInvoice(BaseModel):
    """The engine's output for one logical document (one invoice; a PDF can contain several)."""

    schema_version: int = 1
    document: DocumentInfo = PField(default_factory=DocumentInfo)
    supplier: Party = PField(default_factory=Party)
    buyer: Party = PField(default_factory=Party)
    consignee: Party = PField(default_factory=Party)
    items: list[LineItem] = PField(default_factory=list)
    tax_summary: list[TaxSummaryRow] = PField(default_factory=list)
    totals: Totals = PField(default_factory=Totals)
    issues: list[Issue] = PField(default_factory=list)
    page_range: tuple[int, int] = (0, 0)  # inclusive 0-based page indices within the source file
    text_source: str = "unknown"  # "pdf_text" | "ocr" | "mixed"
    ocr_mean_confidence: float | None = None
    qr_payload: dict[str, Any] | None = None
    engine_version: str = ""

    @property
    def active_items(self) -> list[LineItem]:
        """The lines that count: everything except lines a reviewer removed."""
        return [it for it in self.items if not it.removed]

    def all_issues(self, severity: str | None = None) -> list[Issue]:
        return [i for i in self.issues if severity is None or i.severity == severity]
