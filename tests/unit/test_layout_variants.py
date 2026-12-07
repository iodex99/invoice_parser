"""Layouts beyond the three the engine was first tuned on: a ruled Tally-style bill, a designed invoice with a
coloured band, and a services invoice with wrapped descriptions. Synthetic documents only."""

from __future__ import annotations

import json
from dataclasses import asdict
from decimal import Decimal
from pathlib import Path
from types import ModuleType

import pytest
from invoice_engine.extract import Doc, extract_document, extract_totals
from invoice_engine.text import PageText, Word


@pytest.fixture(scope="module")
def layouts(tmp_path_factory: pytest.TempPathFactory, synth: ModuleType) -> Path:
    out = tmp_path_factory.mktemp("layouts")
    for spec in synth.build_corpus(12, seed=99, layouts=["tally_grid", "modern", "service"]):
        pdf = out / f"{spec.slug}.pdf"
        synth.render(spec, pdf)
        (out / f"{spec.slug}.golden.json").write_text(json.dumps(asdict(synth.golden_for(spec, pdf.name))))
    return out


def test_other_layouts_extract_exactly(layouts: Path, synth_eval: ModuleType) -> None:
    rep = synth_eval.evaluate(layouts)
    assert rep["files"] == 12
    assert rep["failures"] == [], rep["failures"]
    assert rep["confidently_wrong"] == [] and rep["auto_ready_with_wrong_value"] == []


def test_default_corpus_is_unchanged_by_the_new_layouts(synth: ModuleType) -> None:
    """Benchmarks quote the default corpus: adding layouts must not change what it generates."""
    specs = synth.build_corpus(9, seed=777)
    assert [s.layout for s in specs] == ["classic", "split_tax", "compact"] * 3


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


def _totals(*rows: list[tuple[str, float]]) -> dict[str, Decimal | None]:
    doc = Doc([_page(*rows)])
    t = extract_totals(doc, 0)
    return {"grand_total": t.grand_total.value, "taxable": t.taxable_amount.value}


def test_a_bare_total_is_the_grand_total_only_when_the_page_agrees() -> None:
    parts = [
        [("Taxable Value", 0.6), ("1,000.00", 0.85)],
        [("CGST", 0.6), ("90.00", 0.85)],
        [("SGST", 0.6), ("90.00", 0.85)],
    ]
    # an item-table "Total" row before tax: does not add up, so it is not taken as the grand total
    assert _totals(*parts, [("Total", 0.4), ("1,000.00", 0.85)])["grand_total"] is None
    # the bill's total: equals taxable value plus taxes
    assert _totals(*parts, [("Total", 0.4), ("Rs. 1,180.00", 0.8)])["grand_total"] == Decimal("1180.00")
    # or equals the amount in words
    words = [("Rupees One Thousand One Hundred Eighty Only", 0.05)]
    assert _totals([("Total", 0.4), ("INR 1,180.00", 0.8)], words)["grand_total"] == Decimal("1180.00")


def test_buyers_order_number_is_not_a_buyer_label() -> None:
    page = _page(
        [("Seller", 0.05), ("Buyer's Order No.", 0.55)],
        [("Shree Ganesh Trading Co.", 0.05), ("PO-77", 0.55)],
        [("Buyer (Bill to)", 0.05)],
        [("Mehta Hardware Stores", 0.05)],
    )
    inv = extract_document([page])
    assert inv.buyer.legal_name.value == "Mehta Hardware Stores"


def test_an_address_is_never_taken_as_a_name() -> None:
    page = _page(
        [("Kaveri Electricals Pvt Ltd", 0.05)],
        [("FROM", 0.05), ("BILL TO", 0.55)],
        [("No. 44, 2nd Cross, Peenya", 0.05), ("Delta Retail LLP", 0.55)],
    )
    inv = extract_document([page])
    assert inv.supplier.legal_name.value == "Kaveri Electricals Pvt Ltd"
    assert inv.buyer.legal_name.value == "Delta Retail LLP"


@pytest.mark.parametrize("label", ["Buyer Bill to)", "Buyer(Bill to", "Buyer (Bill to)", "Buyer [Bill to]"])
def test_a_label_with_a_bracket_lost_by_ocr_is_not_a_name(label: str) -> None:
    page = _page(
        [("Seller", 0.05)],
        [("Shree Ganesh Trading Co.", 0.05)],
        [(label, 0.05)],
        [("Mehta Hardware Stores", 0.05)],
    )
    inv = extract_document([page])
    assert inv.buyer.legal_name.value == "Mehta Hardware Stores"


@pytest.mark.parametrize("title", ["TAXINVOICE", "TAX INVOICE", "(ORIGINAL FOR RECIPIENT)"])
def test_a_document_title_is_never_the_supplier_name(title: str) -> None:
    page = _page(
        [(title, 0.4)],
        [("Seller", 0.05)],
        [(title, 0.05)],
        [("Original Foods Pvt Ltd", 0.05)],
        [("Buyer", 0.05)],
        [("Mehta Hardware Stores", 0.05)],
    )
    inv = extract_document([page])
    assert inv.supplier.legal_name.value == "Original Foods Pvt Ltd"


def test_an_ocr_slash_read_as_a_letter_marks_the_invoice_number_uncertain() -> None:
    from invoice_engine.extract import _flag_slash_misread
    from invoice_engine.models import Field, FieldStatus, Method

    seen = Field.found("KAVI25-26/0108", "KAVI25-26/0108", Method.OCR, confidence=0.98, status=FieldStatus.OK)
    _flag_slash_misread(seen)
    assert seen.value == "KAVI25-26/0108" and seen.status == FieldStatus.UNCERTAIN
    for value, method in (("KAV/25-26/0108", Method.OCR), ("KAVI25-26/0108", Method.PDF_TEXT)):
        f = Field.found(value, value, method, confidence=0.98, status=FieldStatus.OK)
        _flag_slash_misread(f)
        assert f.status == FieldStatus.OK


def test_a_stamp_across_the_table_end_is_neither_an_item_nor_a_description() -> None:
    from invoice_engine.tables import extract_line_items

    head = [("S.No", 0.06), ("Particulars", 0.13), ("HSN", 0.44), ("Qty", 0.55), ("Rate", 0.64), ("Amount", 0.88)]
    row1 = [("1", 0.06), ("Copper Wire", 0.13), ("85444999", 0.44), ("12", 0.56), ("1,450.00", 0.62)]
    row2 = [("2", 0.06), ("Copper Wire", 0.13), ("85444999", 0.44), ("1", 0.56), ("1,450.00", 0.62)]
    page = _page(
        head,
        [*row1, ("17,400.00", 0.87)],
        [*row2, ("1,450.00", 0.87)],
        [("RECEIVED", 0.47)],
        [("STORES DEPT.", 0.47), ("Taxable Amount", 0.67), ("18,850.00", 0.86)],
    )
    items, _, _ = extract_line_items(Doc([page]))
    assert [i.description.value for i in items] == ["Copper Wire", "Copper Wire"]
    assert [i.taxable_value.value for i in items] == [Decimal("17400.00"), Decimal("1450.00")]
    assert extract_totals(Doc([page]), 0).taxable_amount.value == Decimal("18850.00")


def test_scan_specks_at_the_ends_of_a_description_are_dropped_but_the_raw_reading_is_kept() -> None:
    from invoice_engine.tables import extract_line_items

    head = [("S.No", 0.06), ("Particulars", 0.13), ("HSN", 0.44), ("Qty", 0.55), ("Rate", 0.64), ("Amount", 0.88)]
    page = _page(
        head,
        [("1", 0.06), ("Box 5 Ply:", 0.13), ("48191010", 0.44), ("2", 0.56), ("10.00", 0.64), ("20.00", 0.88)],
        [("2", 0.06), ("Misc.", 0.13), ("48191010", 0.44), ("1", 0.56), ("5.00", 0.64), ("5.00", 0.88)],
    )
    items, _, _ = extract_line_items(Doc([page]))
    assert [i.description.value for i in items] == ["Box 5 Ply", "Misc."]
    assert items[0].description.raw == "Box 5 Ply:"
