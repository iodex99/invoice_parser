"""Faxed and black-and-white pages: speck removal and the OCR misreads it leaves in table cells. A repaired value
is always marked uncertain with the original reading kept as evidence. Synthetic only."""

from __future__ import annotations

from decimal import Decimal

import cv2
import numpy as np
import pytest
from invoice_engine.extract import extract_document
from invoice_engine.imaging import despeckle, is_bilevel, prepare
from invoice_engine.models import ExtractedInvoice, Field, FieldStatus, LineItem, Method
from invoice_engine.numbers import repair_ocr_number
from invoice_engine.tables import _build_item
from invoice_engine.text import PageText, Word
from invoice_engine.validate import validate_invoice


def _fax_page(specks: int = 400) -> tuple[np.ndarray, list[tuple[int, int]]]:
    page = np.full((600, 800), 255, np.uint8)
    cv2.putText(page, "Stretch Wrap Film  4,560.00", (20, 100), cv2.FONT_HERSHEY_SIMPLEX, 1.0, 0, 2)
    cv2.circle(page, (700, 200), 2, 0, -1)  # a full stop on its own: about 13 pixels
    rng = np.random.default_rng(7)
    ys, xs = rng.integers(150, 600, specks), rng.integers(0, 800, specks)
    dots = [(int(y), int(x)) for y, x in zip(ys, xs, strict=True) if abs(int(y) - 200) > 4 or abs(int(x) - 700) > 4]
    for y, x in dots:
        page[y, x] = 0
    return page, dots


def test_single_pixel_specks_are_removed_and_a_full_stop_is_kept() -> None:
    page, dots = _fax_page()
    assert is_bilevel(page)
    clean, removed = despeckle(page, 16.0)
    assert removed >= len(dots) * 0.95
    assert all(clean[y, x] == 255 for y, x in dots)
    assert clean[200, 700] == 0
    assert np.array_equal(clean[:150], page[:150])  # the printed text is untouched


def test_a_fax_is_despeckled_but_a_greyscale_scan_is_not() -> None:
    page, _ = _fax_page()
    assert any(s.startswith("despeckle(") for s in prepare(page).steps)
    grey = cv2.GaussianBlur(page, (5, 5), 0)
    assert not is_bilevel(grey)
    assert not any(s.startswith("despeckle(") for s in prepare(grey).steps)


@pytest.mark.parametrize(
    ("text", "repaired"),
    [
        ("1Q MTR", "10 MTR"),
        ("2O0.00", "200.00"),
        ("1.450.00", "1,450.00"),
        ("17.400.00", "17,400.00"),
        ("1.00.000.00", "1,00,000.00"),
    ],
)
def test_common_ocr_misreads_in_a_number_cell_are_undone(text: str, repaired: str) -> None:
    assert repair_ocr_number(text) == repaired


@pytest.mark.parametrize("text", ["1.450", "1,450.00", "12 NOS", "NOS", "45.5", "BOX"])
def test_a_number_cell_without_a_known_misread_is_left_alone(text: str) -> None:
    assert repair_ocr_number(text) is None


def _cell(text: str, x: float) -> list[Word]:
    return [Word(text, x, 0.3, x + 0.05, 0.31, 0.95, "ocr")]


def test_a_repaired_ocr_amount_is_uncertain_and_keeps_what_ocr_read() -> None:
    cells = {
        "description": _cell("Copper Wire", 0.1),
        "quantity": _cell("12 NOS", 0.5),
        "rate": _cell("1.450.00", 0.6),
        "taxable": _cell("17.400.00", 0.8),
    }
    it = _build_item(1, cells, 0, "ocr")
    assert it.rate.value == Decimal("1450.00")
    assert it.taxable_value.value == Decimal("17400.00")
    for f in (it.rate, it.taxable_value):
        assert f.status == FieldStatus.UNCERTAIN
        assert f.evidence is not None and f.evidence.raw_text in ("1.450.00", "17.400.00")
        assert any("OCR read" in m for m in f.messages)


def test_a_quantity_with_a_letter_for_zero_is_read_and_uncertain() -> None:
    it = _build_item(1, {"description": _cell("PVC Pipe", 0.1), "quantity": _cell("1Q MTR", 0.5)}, 0, "ocr")
    assert it.quantity.value == Decimal("10")
    assert it.quantity.status == FieldStatus.UNCERTAIN
    assert it.uom.value == "MTR"


def test_a_pdf_number_cell_is_never_repaired() -> None:
    it = _build_item(1, {"description": _cell("X", 0.1), "rate": _cell("1.450.00", 0.6)}, 0, "pdf_text")
    assert it.rate.value is None


@pytest.mark.parametrize(
    ("ocr", "fixed"), [("LED PaneI Light 18W", "LED Panel Light 18W"), ("MCB 32A DoubIe Pole", "MCB 32A Double Pole")]
)
def test_a_capital_i_read_for_a_small_l_inside_a_word_is_undone(ocr: str, fixed: str) -> None:
    it = _build_item(1, {"description": _cell(ocr, 0.1)}, 0, "ocr")
    assert it.description.value == fixed
    assert it.description.status == FieldStatus.UNCERTAIN
    assert it.description.evidence is not None and it.description.evidence.raw_text == ocr


@pytest.mark.parametrize("text", ["McIntosh Cable", "IGST Item I", "Wi-Fi Router AI", "iPhone Case", "PVC Pipe IS"])
def test_real_capital_letters_in_a_description_are_kept(text: str) -> None:
    assert _build_item(1, {"description": _cell(text, 0.1)}, 0, "ocr").description.value == text


def test_an_amount_computed_from_an_ocr_quantity_and_rate_is_uncertain() -> None:
    """The amount cell was unreadable; quantity "10" read as ".10" gave a plausible amount of 250.00."""
    it = LineItem(index=1)
    it.quantity = Field.found(Decimal("0.10"), ".10", Method.OCR)
    it.rate = Field.found(Decimal("2500.00"), "2,500.00", Method.OCR)
    inv = ExtractedInvoice(items=[it])
    validate_invoice(inv)
    tv = inv.items[0].taxable_value
    assert tv.value == Decimal("250.00") and tv.is_derived
    assert tv.status == FieldStatus.UNCERTAIN

    pdf = LineItem(index=1)
    pdf.quantity = Field.found(Decimal("10"), "10", Method.PDF_TEXT)
    pdf.rate = Field.found(Decimal("2500.00"), "2,500.00", Method.PDF_TEXT)
    inv2 = ExtractedInvoice(items=[pdf])
    validate_invoice(inv2)
    assert inv2.items[0].taxable_value.status == FieldStatus.OK


def _ocr_page(*rows: list[tuple[str, float]]) -> PageText:
    words = []
    for r, cells in enumerate(rows):
        y = 0.05 + r * 0.02
        for text, x in cells:
            for k, part in enumerate(text.split()):
                x0 = x + k * 0.05
                words.append(Word(part, x0, y, x0 + 0.045, y + 0.012, 0.97, "ocr"))
    return PageText(index=0, width_pt=595, height_pt=842, words=words, source="ocr")


@pytest.mark.parametrize(
    ("gstin_line", "status"), [("GSTIN: 27AAKFS4821M1ZQ", "ok"), ("CSTIN: 20AAKFS4821M1ZQ", "uncertain")]
)
def test_an_ocr_supplier_name_is_ok_only_when_its_gstin_reads_valid(gstin_line: str, status: str) -> None:
    page = _ocr_page(
        [("TAX INVOICE", 0.4)],
        [("Seller", 0.05)],
        [("Kaveri Electricais Pvt Ltd", 0.05), ("Invoice No. KAV/25-26/0054", 0.6)],
        [(gstin_line, 0.05)],
    )
    inv = extract_document([page])
    assert inv.supplier.legal_name.value == "Kaveri Electricais Pvt Ltd"
    assert inv.supplier.legal_name.status.value == status


def _hsn_row(qty: str, rate: str, amount: str, source: str = "ocr") -> dict[str, list[Word]]:
    return {
        "description": _cell("Corrugated Box 5 Ply", 0.1),
        "quantity": _cell(qty, 0.5),
        "rate": _cell(rate, 0.6),
        "taxable": _cell(amount, 0.8),
    }


def test_an_hsn_code_glued_to_the_quantity_is_split_where_the_arithmetic_agrees() -> None:
    it = _build_item(1, _hsn_row("48191010100", "38.75", "3,875.00"), 0, "ocr")
    assert it.hsn_sac.value == "48191010" and it.quantity.value == Decimal("100")
    assert it.hsn_sac.status == FieldStatus.UNCERTAIN and it.quantity.status == FieldStatus.UNCERTAIN


def test_a_quantity_cell_holding_only_the_hsn_code_gets_amount_over_rate() -> None:
    it = _build_item(1, _hsn_row("48191010", "38.75", "38.75"), 0, "ocr")
    assert it.hsn_sac.value == "48191010"
    assert it.quantity.value == Decimal("1") and it.quantity.is_derived
    assert it.quantity.status == FieldStatus.UNCERTAIN


@pytest.mark.parametrize(
    ("qty", "rate", "amount", "source"),
    [
        ("123456", "2.00", "2,46,912.00", "ocr"),  # a real six-digit quantity
        ("48191010100", "38.75", "5,000.00", "ocr"),  # no split makes the line add up
        ("48191010100", "38.75", "3,875.00", "pdf_text"),  # digital text is never re-split
    ],
)
def test_a_quantity_is_not_split_without_arithmetic_or_from_digital_text(
    qty: str, rate: str, amount: str, source: str
) -> None:
    it = _build_item(1, _hsn_row(qty, rate, amount), 0, source)
    assert it.hsn_sac.value is None
    assert it.quantity.value == Decimal(qty)


def test_the_split_also_replaces_an_unreadable_hsn_cell() -> None:
    row = _hsn_row("85362010100", "315.00", "31,500.00")
    row["hsn"] = _cell("MCB32A", 0.4)  # the columns shifted: description text landed under HSN
    it = _build_item(1, row, 0, "ocr")
    assert it.hsn_sac.value == "85362010" and it.quantity.value == Decimal("100")
