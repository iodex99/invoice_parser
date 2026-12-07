"""End-to-end extraction on generated invoices with known answers.

Digital PDFs must be extracted exactly. Simulated scans run through OCR and are held to a lower bar; they are
marked slow/ocr because OCR on a CPU takes seconds per page.
"""

from __future__ import annotations

import random
from pathlib import Path
from types import ModuleType

import pytest


@pytest.fixture(scope="module")
def corpus(tmp_path_factory: pytest.TempPathFactory, synth: ModuleType) -> Path:
    out = tmp_path_factory.mktemp("synthetic")
    rnd = random.Random(5)
    for spec in synth.build_corpus(9, seed=4242):
        pdf = out / f"{spec.slug}.pdf"
        synth.render(spec, pdf)
        golden = synth.golden_for(spec, pdf.name)
        import json
        from dataclasses import asdict

        (out / f"{spec.slug}.golden.json").write_text(json.dumps(asdict(golden)), encoding="utf-8")
        if spec.slug in {"syn_000", "syn_001", "syn_004"}:
            synth.rasterize(pdf, out / f"{spec.slug}.scan.png", rnd=rnd)
    return out


def test_digital_pdfs_extract_exactly(corpus: Path, synth_eval: ModuleType) -> None:
    rep = synth_eval.evaluate(corpus)
    assert rep["files"] == 9
    assert rep["failures"] == [], rep["failures"]
    assert rep["overall"] == 1.0


def test_generated_invoices_validate_cleanly(corpus: Path) -> None:
    from datetime import date

    from invoice_engine.pipeline import PipelineOptions, process_file

    for pdf in sorted(corpus.glob("*.pdf")):
        res = process_file(pdf, options=PipelineOptions(decode_qr=False, today=date(2026, 3, 31)))
        assert len(res.invoices) == 1
        errors = [i.code for i in res.invoices[0].issues if i.severity == "error"]
        assert errors == [], f"{pdf.name}: {errors}"


@pytest.mark.slow
@pytest.mark.ocr
def test_scans_extract_with_high_accuracy(corpus: Path, synth_eval: ModuleType) -> None:
    rep = synth_eval.evaluate(corpus, scans=True)
    assert rep["files"] == 3
    assert rep["overall"] >= 0.95, rep["failures"]
    acc = rep["field_accuracy"]
    for key in ("supplier_gstin", "buyer_gstin", "grand_total"):
        assert acc[key] == 1.0, rep["failures"]


@pytest.mark.slow
@pytest.mark.ocr
def test_sideways_scans_are_turned_upright(corpus: Path, synth_eval: ModuleType, tmp_path: Path) -> None:
    """Pages scanned on their side read confidently as vertical text; the engine must still turn them upright."""
    import shutil

    import cv2

    for slug, turn in (("syn_000", cv2.ROTATE_90_CLOCKWISE), ("syn_004", cv2.ROTATE_90_COUNTERCLOCKWISE)):
        img = cv2.imread(str(corpus / f"{slug}.scan.png"), cv2.IMREAD_GRAYSCALE)
        cv2.imwrite(str(tmp_path / f"{slug}.scan.png"), cv2.rotate(img, turn))
        shutil.copy(corpus / f"{slug}.golden.json", tmp_path / f"{slug}.golden.json")
    rep = synth_eval.evaluate(tmp_path, scans=True)
    assert rep["files"] == 2
    assert rep["overall"] >= 0.95, rep["failures"]
    for key in ("supplier_gstin", "buyer_gstin", "grand_total"):
        assert rep["field_accuracy"][key] == 1.0, rep["failures"]


@pytest.mark.slow
@pytest.mark.ocr
def test_upside_down_scans_are_turned_upright(corpus: Path, synth_eval: ModuleType, tmp_path: Path) -> None:
    """The OCR's per-line classifier would read each line of an upside-down page the right way round while the
    layout stays inverted (title at the bottom, table rows right to left): the page itself must be turned."""
    import shutil

    import cv2

    img = cv2.imread(str(corpus / "syn_001.scan.png"), cv2.IMREAD_GRAYSCALE)
    cv2.imwrite(str(tmp_path / "syn_001.scan.png"), cv2.rotate(img, cv2.ROTATE_180))
    shutil.copy(corpus / "syn_001.golden.json", tmp_path / "syn_001.golden.json")
    rep = synth_eval.evaluate(tmp_path, scans=True)
    assert rep["files"] == 1
    # Read upright, the page scores like an upright scan; read inverted it scored about 0.3 and no line item was
    # right. One page is a small sample: a single OCR misread ("KAV/" read as "KAVI") costs about 5 points.
    assert rep["overall"] >= 0.9, rep["failures"]
    assert rep["field_accuracy"]["line_items"] >= 0.75, rep["failures"]
    for key in ("supplier_gstin", "buyer_gstin", "grand_total", "taxable_amount"):
        assert rep["field_accuracy"][key] == 1.0, rep["failures"]


def test_corpus_exports_to_verified_tally_package(corpus: Path, synth: ModuleType, tmp_path: Path) -> None:
    from datetime import date

    from invoice_engine.classify import CompanyProfile, classify
    from invoice_engine.pipeline import PipelineOptions, process_file
    from tally_templates.package import ExportItem, build_export_package
    from tally_templates.vouchers import LedgerMapping, build_voucher

    opts = PipelineOptions(decode_qr=False, today=date(2026, 3, 31))
    for seller in synth.SELLERS:
        company = CompanyProfile(seller.name, gstins=[seller.gstin])
        items: list[ExportItem] = []
        for pdf in sorted(corpus.glob("*.pdf")):
            inv = process_file(pdf, options=opts).invoices[0]
            cls = classify(inv, company)
            if cls.category is None:
                continue
            r = build_voucher(inv, cls, LedgerMapping(use_inventory=True), source_ref=pdf.stem)
            # the only acceptable refusal on this corpus: mixed GST rates with no per-item rate printed
            assert r.ok or {i.code for i in r.issues} == {"unknown_rate"}, (pdf.name, r.issues)
            items.append(ExportItem(pdf.stem, pdf.name, seller.gstin, r.voucher, r.issues))
        if not items:
            continue
        summary = build_export_package(
            items, tmp_path / f"{seller.gstin}.zip", company_name=seller.name, generator_version="test"
        )
        assert all(w.verification.passed for w in summary.workbooks)
        assert summary.exported + summary.excluded == len(items)
