"""OCR misreads found on faxed, faded and crumpled scans that produced a wrong value marked OK. Each must now give
the right value or leave the field for review; none may give a wrong value with no doubt attached. Synthetic only."""

from __future__ import annotations

from decimal import Decimal

import pytest
from invoice_engine.extract import Doc, extract_document, extract_totals
from invoice_engine.models import ExtractedInvoice, Field, LineItem, Method
from invoice_engine.numbers import find_amounts
from invoice_engine.text import PageText, Word
from invoice_engine.validate import validate_invoice


def _page(*rows: list[tuple[str, float]]) -> PageText:
    """One page of PDF text: each row is a list of (text, x0) cells on its own line."""
    words = []
    for r, cells in enumerate(rows):
        y = 0.05 + r * 0.02
        for text, x in cells:
            for k, part in enumerate(text.split()):
                x0 = x + k * 0.05
                words.append(Word(part, x0, y, x0 + 0.045, y + 0.012))
    return PageText(index=0, width_pt=595, height_pt=842, words=words)


@pytest.mark.parametrize("text", ["91;214.00", "17;225.00", "465:00", '".4,200.00', "1234,567.00", "6:300:00"])
def test_a_number_with_a_misread_separator_is_not_cut_down_to_its_tail(text: str) -> None:
    assert find_amounts(text) == []


@pytest.mark.parametrize(
    ("text", "amounts"),
    [
        ("Total INR 1,00,325.00", ["100325.00"]),
        ("1,450.00 NOS", ["1450.00"]),
        ("Rs. 5,000 and 300.50", ["5000", "300.50"]),
        ("Time 12:30 Amount 500.00", ["500.00"]),
    ],
)
def test_ordinary_amounts_are_still_read(text: str, amounts: list[str]) -> None:
    assert [str(v) for v, _, _ in find_amounts(text)] == amounts


def test_a_grand_total_faxed_with_a_semicolon_is_left_for_review() -> None:
    t = extract_totals(
        Doc([_page([("Taxable Value", 0.6), ("77,300.00", 0.85)], [("Invoice Total", 0.6), ("91;214.00", 0.85)])]), 0
    )
    assert t.grand_total.value is None


def test_a_speck_before_total_still_reads_the_bare_total() -> None:
    words = [("Total in words: Rupees One Lakh Three Hundred Twenty Five Only", 0.05)]
    t = extract_totals(Doc([_page([(": Total", 0.58), ("INR 1,00,325.00", 0.79)], words)]), 0)
    assert t.grand_total.value == Decimal("100325.00")


def test_a_reference_line_is_never_the_supplier_name() -> None:
    """OCR put the invoice number and date (right column) a little above the seller's name."""
    page = _page(
        [("TAX INVOICE", 0.49)],
        [("Invoice. No.", 0.50), ("Dated.", 0.72)],
        [("SHR/25-26/0104", 0.50), ("30-Jun-25", 0.72)],
        [("Shree Ganesh Trading Co.", 0.06)],
        [("Shop 12, Laxmi Market, Station Road", 0.06)],
        [("GSTIN/UIN: 27AAKFS4821M1ZQ", 0.06)],
        [("Buyer (Sill to)", 0.06)],
        [("Delta Retail LLP", 0.06)],
    )
    inv = extract_document([page])
    assert inv.supplier.legal_name.value == "Shree Ganesh Trading Co."
    assert inv.document.invoice_number.value == "SHR/25-26/0104"  # "Invoice. No." with a speck is still the label
    assert inv.buyer.legal_name.value == "Delta Retail LLP"  # "Sill to": the B of "Bill to" read as S


@pytest.mark.parametrize("label", ["BILL:TO'", "BILL TO"])
def test_a_bill_to_label_with_specks_is_not_a_name(label: str) -> None:
    page = _page(
        [("Kaveri Electricals Pvt Ltd", 0.05)],
        [("FROM", 0.05), (label, 0.55)],
        [("No. 44, 2nd Cross, Peenya", 0.05), ("Delta Retail LLP", 0.55)],
    )
    assert extract_document([page]).buyer.legal_name.value == "Delta Retail LLP"


def test_a_credit_note_never_takes_the_original_invoice_number_or_date() -> None:
    page = _page(
        [("CREDIT NOTE", 0.07)],
        [("Note # CN/25-26/015", 0.78)],
        [("Kaveri Electricals Pvt Ltd", 0.07), ("Oate: 03 Apr 2025", 0.82)],  # "Date" misread: left for review
        [("FROM", 0.07), ("BILL TO", 0.53)],
        [("Original Invoice No.: KAV/25-26/0054", 0.07)],
        [("Original Invoice Date: 14/03/2025", 0.07)],
    )
    doc = extract_document([page]).document
    assert doc.invoice_number.value == "CN/25-26/015"
    assert doc.original_invoice_number.value == "KAV/25-26/0054"
    assert doc.invoice_date.value is None


def test_a_delivery_note_number_is_not_the_invoice_number() -> None:
    page = _page([("TAX INVOICE", 0.4)], [("Delivery Note No. DN-778", 0.05)], [("Invoice No. INV-1001", 0.55)])
    assert extract_document([page]).document.invoice_number.value == "INV-1001"


def _line(i: int, amount: str) -> LineItem:
    it = LineItem(index=i)
    it.quantity = Field.found(Decimal(1), "1", Method.OCR)
    it.rate = Field.found(Decimal(amount), amount, Method.OCR)
    it.taxable_value = Field.found(Decimal(amount), amount, Method.OCR)
    return it


def test_taxable_value_is_not_computed_from_lines_that_disagree_with_the_printed_sub_total() -> None:
    inv = ExtractedInvoice(items=[_line(1, "225.00"), _line(2, "8268.00")])
    inv.totals.subtotal = Field.found(Decimal("86420.00"), "86,420.00", Method.OCR)
    validate_invoice(inv)
    assert inv.totals.taxable_amount.value is None
    assert "subtotal_sum_mismatch" in {i.code for i in inv.issues}

    agree = ExtractedInvoice(items=[_line(1, "225.00"), _line(2, "8268.00")])
    agree.totals.subtotal = Field.found(Decimal("8493.00"), "8,493.00", Method.OCR)
    validate_invoice(agree)
    assert agree.totals.taxable_amount.value == Decimal("8493.00")


def test_a_taxable_value_summed_from_ocr_lines_is_uncertain() -> None:
    from invoice_engine.models import FieldStatus

    scan = ExtractedInvoice(items=[_line(1, "225.00"), _line(2, "8268.00")])  # no sub-total printed
    validate_invoice(scan)
    assert scan.totals.taxable_amount.value == Decimal("8493.00")
    assert scan.totals.taxable_amount.status == FieldStatus.UNCERTAIN

    pdf = ExtractedInvoice(items=[_line(1, "225.00")])
    for f in (pdf.items[0].quantity, pdf.items[0].rate, pdf.items[0].taxable_value):
        assert f.evidence is not None
        f.evidence.method = Method.PDF_TEXT
    validate_invoice(pdf)
    assert pdf.totals.taxable_amount.status == FieldStatus.OK


def test_an_ocr_name_with_a_glued_company_suffix_is_uncertain_but_unchanged() -> None:
    from invoice_engine.extract import _flag_glued_suffix
    from invoice_engine.models import FieldStatus

    glued = Field.found("Delta RetailLLP", "Delta RetailLLP", Method.OCR, confidence=0.97, status=FieldStatus.OK)
    _flag_glued_suffix(glued)
    assert glued.value == "Delta RetailLLP" and glued.status == FieldStatus.UNCERTAIN
    for name in ("Delta Retail LLP", "Kaveri Electricals Pvt Ltd", "Shree Ganesh Traders"):
        f = Field.found(name, name, Method.OCR, confidence=0.97, status=FieldStatus.OK)
        _flag_glued_suffix(f)
        assert f.status == FieldStatus.OK, name


def test_a_seller_label_missing_a_letter_is_not_the_name() -> None:
    page = _page(
        [("TAX INVOICE", 0.4)],
        [("Seler", 0.05)],
        [("Kaveri Electricals Pvt Ltd", 0.05)],
        [("Buyer", 0.05)],
        [("Delta Retail LLP", 0.05)],
    )
    assert extract_document([page]).supplier.legal_name.value == "Kaveri Electricals Pvt Ltd"


@pytest.mark.parametrize(
    "name", ["Galaxy Mobile Distributors - Navi Mumbai", "Vision Contact Lenses Pvt Ltd", "Metro Phone Mart"]
)
def test_a_contact_word_inside_a_party_name_is_part_of_the_name(name: str) -> None:
    page = _page(
        [("TAX INVOICE", 0.45)],
        [(name, 0.06), ("Invoice No. GMD/2026/1187", 0.55)],
        [("Sector 19, Vashi", 0.06)],
        [("Mobile: 9876543210", 0.06)],
        [("GSTIN/UIN: 27AALCG6677B1ZC", 0.06)],
        [("Buyer (Bill to)", 0.06)],
        [("Delta Retail LLP", 0.06)],
        [("Contact 022-28361234", 0.06)],
    )
    inv = extract_document([page])
    assert inv.supplier.legal_name.value == name
    assert inv.supplier.phone.value == "9876543210"
    assert "Mobile: 9876543210" not in inv.supplier.address_lines
    assert inv.buyer.legal_name.value == "Delta Retail LLP"
