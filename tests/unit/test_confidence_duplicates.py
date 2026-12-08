from datetime import date
from decimal import Decimal

from invoice_engine.confidence import Route, field_score, score_document
from invoice_engine.duplicates import DuplicateKind, Fingerprint, find_duplicates, invoice_no_key
from invoice_engine.models import DocumentType, ExtractedInvoice, Field, FieldStatus, Issue, Method


def _good_invoice(method: Method = Method.PDF_TEXT) -> ExtractedInvoice:
    inv = ExtractedInvoice()
    d, t = inv.document, inv.totals
    d.document_type = Field.found(DocumentType.TAX_INVOICE, "TAX INVOICE", method)
    d.invoice_number = Field.found("A/1", "A/1", method)
    d.invoice_date = Field.found(date(2025, 5, 1), "01-05-2025", method)
    inv.supplier.gstin = Field.found("27AAPFU0939F1ZV", "27AAPFU0939F1ZV", method)
    inv.supplier.legal_name = Field.found("Alpha", "Alpha", method)
    inv.buyer.legal_name = Field.found("Beta", "Beta", method)
    t.taxable_amount = Field.found(Decimal("100"), "100", method)
    t.igst = Field.found(Decimal("18"), "18", method)
    t.grand_total = Field.found(Decimal("118"), "118", method)
    return inv


def test_clean_digital_invoice_is_auto_ready() -> None:
    s = score_document(_good_invoice())
    assert s.route == Route.AUTO_READY and s.score >= 0.95


def test_warning_routes_to_review() -> None:
    inv = _good_invoice()
    inv.issues.append(Issue(code="x", severity="warning", message="check", fields=["totals.grand_total"]))
    s = score_document(inv)
    assert s.route == Route.NEEDS_REVIEW and s.field_scores["totals.grand_total"] <= 0.6


def test_error_blocks() -> None:
    inv = _good_invoice()
    inv.issues.append(Issue(code="y", severity="error", message="bad"))
    assert score_document(inv).route == Route.BLOCKED


def test_low_ocr_confidence_needs_review() -> None:
    inv = _good_invoice(Method.OCR)
    inv.totals.grand_total = Field.found(Decimal("118"), "118", Method.OCR, confidence=0.6)
    s = score_document(inv)
    assert s.route == Route.NEEDS_REVIEW and s.field_scores["totals.grand_total"] < 0.95


def test_field_score_ordering() -> None:
    ok = Field.found("x", "x", Method.PDF_TEXT)
    unsure = Field.found("x", "x", Method.PDF_TEXT, status=FieldStatus.UNCERTAIN)
    user = Field.found("x", "x", Method.OCR, confidence=0.2)
    user.user_value = "y"
    assert field_score(user) == 1.0 > field_score(ok) > field_score(unsure) > field_score(Field()) == 0.0


def _fp(doc: str, **kw: object) -> Fingerprint:
    base: dict[str, object] = {
        "doc_id": doc,
        "company_id": "c1",
        "sha256": doc * 8,
        "first_page_hash": None,
        "supplier_key": "27AAPFU0939F1ZV",
        "invoice_no_key": invoice_no_key("INV/25-26/0101"),
        "invoice_date": date(2025, 5, 1),
        "grand_total": Decimal("118"),
    }
    base.update(kw)
    return Fingerprint(**base)  # type: ignore[arg-type]


def test_invoice_no_normalisation() -> None:
    assert invoice_no_key("inv-25-26-101") == invoice_no_key("INV/25-26/0101")
    assert invoice_no_key("INV/25-26/0102") != invoice_no_key("INV/25-26/0101")


def test_exact_and_accounting_duplicates() -> None:
    a = _fp("a")
    assert find_duplicates(_fp("b", sha256=a.sha256), [a])[0].kind == DuplicateKind.EXACT_FILE
    m = find_duplicates(_fp("b"), [a])[0]
    assert m.kind == DuplicateKind.ACCOUNTING and m.score == 0.99
    revised = find_duplicates(_fp("b", grand_total=Decimal("120")), [a])[0]
    assert revised.score < 0.99 and "revised" in revised.detail


def test_no_cross_company_or_cross_year_accounting_match() -> None:
    a = _fp("a")
    assert find_duplicates(_fp("b", company_id="c2"), [a]) == []
    assert find_duplicates(_fp("b", invoice_date=date(2026, 5, 1)), [a]) == []


def test_visual_duplicate() -> None:
    h = "01" * 128
    near = "11" + h[2:]
    a = _fp("a", first_page_hash=h, invoice_no_key=None)
    m = find_duplicates(_fp("b", first_page_hash=near, invoice_no_key=None), [a])
    assert m and m[0].kind == DuplicateKind.VISUAL


def test_other_bill_on_the_same_template_is_not_a_visual_duplicate() -> None:
    h = "01" * 128
    a = _fp("a", first_page_hash=h)
    other_bill = _fp(
        "b", first_page_hash=h, invoice_no_key=invoice_no_key("INV/25-26/0102"), grand_total=Decimal("590")
    )
    assert find_duplicates(other_bill, [a]) == []
    # a re-scan whose number OCR misread still has the same total, so it is still shown
    misread = _fp("c", first_page_hash=h, invoice_no_key=invoice_no_key("INV/25-26/0181"))
    assert [m.kind for m in find_duplicates(misread, [a])] == [DuplicateKind.VISUAL]
    # nothing read on one side: the picture is all there is to go on
    unread = _fp("d", first_page_hash=h, invoice_no_key=None, grand_total=None)
    assert [m.kind for m in find_duplicates(unread, [a])] == [DuplicateKind.VISUAL]
