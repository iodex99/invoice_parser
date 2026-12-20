"""One file, many invoices: combined PDFs, invoices over several pages, and copies of the same invoice."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path
from types import ModuleType
from typing import Any

import pypdfium2 as pdfium
import pytest
from invoice_engine import pipeline
from invoice_engine.models import ExtractedInvoice
from invoice_engine.qr import EInvoiceQr

OPTS = pipeline.PipelineOptions(today=date(2026, 3, 31), decode_qr=False)
Combine = Callable[..., Path]


@pytest.fixture
def combine(synth: ModuleType, tmp_path: Path) -> Combine:
    """Combine(spec, (spec, page), ...): one PDF from whole invoices or single pages of them."""

    def make(*parts: Any) -> Path:
        out = pdfium.PdfDocument.new()
        for k, part in enumerate(parts):
            spec, pages = part if isinstance(part, tuple) else (part, None)
            one = tmp_path / f"part{k}.pdf"
            synth.render(spec, one)
            out.import_pages(pdfium.PdfDocument(str(one)), pages=None if pages is None else [pages])
        path = tmp_path / "combined.pdf"
        out.save(str(path))
        return path

    return make


def read(path: Path) -> list[ExtractedInvoice]:
    return pipeline.process_file(path, options=OPTS).invoices


def found(invoices: list[ExtractedInvoice]) -> list[tuple[str | None, tuple[int, int], int]]:
    return [(i.document.invoice_number.value, i.page_range, len(i.items)) for i in invoices]


@pytest.mark.parametrize("layout", ["classic", "split_tax", "compact", "tally_grid", "modern", "service"])
def test_every_invoice_of_a_combined_pdf_is_found(layout: str, synth: ModuleType, combine: Combine) -> None:
    """TallyPrime prints the number under its label: a file of such bills used to be read as a single invoice."""
    specs = [s for s in synth.build_corpus(9, seed=99, layouts=[layout]) if not s.extra_pages_of_items][:6]
    want = [(s.number, (k, k), len(s.items)) for k, s in enumerate(specs)]
    got = read(combine(*specs))
    assert found(got) == want
    assert [i.totals.grand_total.value for i in got] == [s.totals()["grand_total"] for s in specs]


def two_page_spec(synth: ModuleType) -> Any:
    return next(s for s in synth.build_corpus(7, seed=4242) if s.extra_pages_of_items)


def test_an_invoice_over_two_pages_stays_one_between_others(synth: ModuleType, combine: Combine) -> None:
    long = two_page_spec(synth)
    a, b = synth.build_corpus(2, seed=99, layouts=["tally_grid"])
    assert found(read(combine(a, long, b))) == [
        (a.number, (0, 0), len(a.items)),
        (long.number, (1, 2), 24),
        (b.number, (3, 3), len(b.items)),
    ]


@pytest.mark.parametrize("layout", ["classic", "tally_grid", "modern"])
def test_copies_of_an_invoice_are_not_counted_again(layout: str, synth: ModuleType, combine: Combine) -> None:
    a, b = synth.build_corpus(2, seed=99, layouts=[layout])
    got = read(combine(a, a, a, b))
    assert found(got) == [(a.number, (0, 2), len(a.items)), (b.number, (3, 3), len(b.items))]
    notes = [i for i in got[0].issues if i.code == "extract_copies"]
    assert [(i.severity, i.message) for i in notes] == [
        ("info", "Pages 2 and 3 are copies of this invoice and were not counted again.")
    ]
    assert not got[1].issues or all(i.code != "extract_copies" for i in got[1].issues)


@pytest.mark.parametrize("order", [(0, 1, 0, 1), (0, 0, 1, 1)])
def test_copies_of_a_two_page_invoice(order: tuple[int, ...], synth: ModuleType, combine: Combine) -> None:
    long = two_page_spec(synth)
    got = read(combine(*[(long, page) for page in order]))
    assert found(got) == [(long.number, (0, 3), 24)]
    assert got[0].totals.grand_total.value == long.totals()["grand_total"]


def test_monthly_bills_that_differ_only_in_number_and_date_are_separate(synth: ModuleType, combine: Combine) -> None:
    (jan,) = synth.build_corpus(1, seed=99, layouts=["tally_grid"])
    feb = replace(jan, number=jan.number[:-1] + "9", date=jan.date + timedelta(days=31))
    assert [i.document.invoice_number.value for i in read(combine(jan, feb))] == [jan.number, feb.number]


def test_two_suppliers_may_use_the_same_number(synth: ModuleType, combine: Combine) -> None:
    a, b = synth.build_corpus(2, seed=99, layouts=["classic"])
    assert a.seller is not b.seller
    b = replace(b, number=a.number)
    got = read(combine(a, b))
    assert [i.supplier.gstin.value for i in got] == [a.seller.gstin, b.seller.gstin]


def test_each_e_invoice_qr_is_checked_against_its_own_invoice(
    synth: ModuleType, combine: Combine, monkeypatch: pytest.MonkeyPatch
) -> None:
    a, b = synth.build_corpus(2, seed=99, layouts=["classic"])
    seen = iter([None, EInvoiceQr({"DocNo": b.number, "SellerGstin": b.seller.gstin}, None, "")])
    monkeypatch.setattr(pipeline, "find_einvoice", lambda *_: next(seen))
    opts = replace(OPTS, decode_qr=True)
    got = pipeline.process_file(combine(a, b), options=opts).invoices
    assert got[0].qr_payload is None and got[1].qr_payload is not None
    assert not [i for g in got for i in g.issues if i.code == "extract_qr_mismatch"]


@pytest.mark.slow
def test_a_scanned_file_of_several_invoices_and_a_copy(synth: ModuleType, combine: Combine, tmp_path: Path) -> None:
    """The same from pictures of the pages, with no text in the file: every page goes through OCR."""
    a, b = synth.build_corpus(2, seed=99, layouts=["tally_grid"])
    pages = [p.render(scale=200 / 72).to_pil().convert("L") for p in pdfium.PdfDocument(str(combine(a, a, b)))]
    scan = tmp_path / "scan.pdf"
    pages[0].save(scan, save_all=True, append_images=pages[1:], resolution=200)
    assert found(read(scan)) == [(a.number, (0, 1), len(a.items)), (b.number, (2, 2), len(b.items))]
