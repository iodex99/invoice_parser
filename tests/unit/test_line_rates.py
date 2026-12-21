"""Bills that mix GST rates without printing the rate on each line: the rate of a line is taken from the bill's own
HSN-wise tax summary when the summary agrees with the lines, and asked for otherwise (never guessed)."""

from __future__ import annotations

from collections import defaultdict
from decimal import Decimal
from pathlib import Path
from types import ModuleType
from typing import Any

from invoice_engine.classify import CompanyProfile, classify
from invoice_engine.models import ExtractedInvoice
from invoice_engine.pipeline import process_file
from tally_templates.vouchers import BuildResult, LedgerMapping, build_voucher


def _mixed(synth: ModuleType, layout: str) -> Any:
    """A one-page bill of the given layout whose items carry more than one GST rate."""
    return next(
        s
        for s in synth.build_corpus(40, 31, [layout])
        if len({i.gst_rate for i in s.items}) > 1 and not s.extra_pages_of_items and s.title == "TAX INVOICE"
    )


def _read(synth: ModuleType, spec: Any, tmp_path: Path) -> ExtractedInvoice:
    pdf = tmp_path / f"{spec.slug}.pdf"
    synth.render(spec, pdf)
    return process_file(pdf).invoices[0]


def _build(spec: Any, inv: ExtractedInvoice) -> BuildResult:
    cls = classify(inv, CompanyProfile(spec.buyer.name, gstins=[spec.buyer.gstin]))
    return build_voucher(inv, cls, LedgerMapping(), company_state_code=spec.buyer.gstin[:2])


def test_the_hsn_summary_gives_the_rate_of_lines_printed_without_one(synth: ModuleType, tmp_path: Path) -> None:
    spec = _mixed(synth, "tally_grid")
    inv = _read(synth, spec, tmp_path)
    assert all(it.gst_rate.effective is None for it in inv.active_items)  # this layout prints no rate per line

    # the summary's headings sit left of their right-aligned amounts; each amount still lands in its own column
    want: dict[str, list[Decimal]] = defaultdict(lambda: [Decimal(0), Decimal(0)])
    for it in spec.items:
        cgst, _sgst, igst = it.tax(spec.interstate)
        want[it.hsn][0] += it.taxable
        want[it.hsn][1] += igst if spec.interstate else cgst
    got = {r.hsn_sac: [r.taxable_value, r.igst if spec.interstate else r.cgst] for r in inv.tax_summary}
    assert got == dict(want)

    r = _build(spec, inv)
    assert r.voucher is not None, r.issues
    by_rate: dict[Decimal, Decimal] = defaultdict(Decimal)
    for it in spec.items:
        by_rate[it.gst_rate] += it.taxable
    booked = sorted(e.amount for e in r.voucher.entries if e.role in ("purchase_ledger", "sales_ledger"))
    assert booked == sorted(by_rate.values())  # one ledger line per rate, each with that rate's taxable value


def test_a_summary_that_disagrees_with_the_lines_is_not_used(synth: ModuleType, tmp_path: Path) -> None:
    spec = _mixed(synth, "tally_grid")
    inv = _read(synth, spec, tmp_path)
    row = inv.tax_summary[0]
    row.taxable_value = (row.taxable_value or Decimal(0)) + Decimal("100.00")
    r = _build(spec, inv)
    assert r.voucher is None and [i.code for i in r.issues] == ["unknown_rate"]


def test_a_bill_with_no_rates_and_no_summary_is_refused_not_guessed(synth: ModuleType, tmp_path: Path) -> None:
    spec = _mixed(synth, "compact")
    inv = _read(synth, spec, tmp_path)
    assert not inv.tax_summary
    r = _build(spec, inv)
    assert r.voucher is None and r.issues[0].code == "unknown_rate"
    assert "Enter the GST rate" in r.issues[0].message
