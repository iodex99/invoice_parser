"""Freight, packing and other charges carry GST at the rate of the goods they go with. The printed tax total then
exceeds the sum of the line taxes by exactly that tax, which is not a misread. Synthetic values only."""

from __future__ import annotations

from decimal import Decimal

from invoice_engine.models import ExtractedInvoice, Field, LineItem, Method
from invoice_engine.validate import validate_invoice


def _f(v: str) -> Field[Decimal]:
    return Field.found(Decimal(v), v, Method.PDF_TEXT)


def _line(i: int, taxable: str, rate: str, *, igst: str | None = None, cgst: str | None = None) -> LineItem:
    it = LineItem(index=i)
    it.quantity = _f("1")
    it.rate = _f(taxable)
    it.taxable_value = _f(taxable)
    it.gst_rate = _f(rate)
    if igst is not None:
        it.igst = _f(igst)
    if cgst is not None:
        it.cgst = _f(cgst)
        it.sgst = _f(cgst)
    return it


def _codes(inv: ExtractedInvoice) -> set[str]:
    return {i.code for i in inv.issues}


def test_igst_on_freight_is_not_a_line_sum_mismatch() -> None:
    inv = ExtractedInvoice(items=[_line(1, "1000.00", "18", igst="180.00")])
    t = inv.totals
    t.taxable_amount, t.freight, t.igst, t.grand_total = _f("1000.00"), _f("250.00"), _f("225.00"), _f("1475.00")
    validate_invoice(inv)
    assert "igst_sum_mismatch" not in _codes(inv)


def test_cgst_and_sgst_on_freight_are_not_line_sum_mismatches() -> None:
    inv = ExtractedInvoice(items=[_line(1, "1000.00", "12", cgst="60.00"), _line(2, "2000.00", "18", cgst="180.00")])
    t = inv.totals
    t.taxable_amount, t.freight = _f("3000.00"), _f("500.00")
    t.cgst, t.sgst, t.grand_total = _f("285.00"), _f("285.00"), _f("4070.00")  # freight at the 18% line rate
    validate_invoice(inv)
    assert not {"cgst_sum_mismatch", "sgst_sum_mismatch"} & _codes(inv)


def test_a_gap_that_is_not_tax_on_the_charges_is_still_flagged() -> None:
    inv = ExtractedInvoice(items=[_line(1, "1000.00", "18", igst="180.00")])
    t = inv.totals
    t.taxable_amount, t.freight, t.igst, t.grand_total = _f("1000.00"), _f("250.00"), _f("270.00"), _f("1520.00")
    validate_invoice(inv)
    assert "igst_sum_mismatch" in _codes(inv)

    no_charges = ExtractedInvoice(items=[_line(1, "1000.00", "18", igst="180.00")])
    t = no_charges.totals
    t.taxable_amount, t.igst, t.grand_total = _f("1000.00"), _f("225.00"), _f("1225.00")
    validate_invoice(no_charges)
    assert "igst_sum_mismatch" in _codes(no_charges)


def test_line_rate_shown_only_by_the_line_tax_still_explains_the_freight_tax() -> None:
    """Layouts with no rate column: 180.00 on 1000.00 is 18%, so 45.00 more IGST is 18% of the 250.00 freight."""
    no_rate = _line(1, "1000.00", "18", igst="180.00")
    no_rate.gst_rate = Field()
    inv = ExtractedInvoice(items=[no_rate])
    t = inv.totals
    t.taxable_amount, t.freight, t.igst, t.grand_total = _f("1000.00"), _f("250.00"), _f("225.00"), _f("1475.00")
    validate_invoice(inv)
    assert "igst_sum_mismatch" not in _codes(inv)
    assert inv.items[0].gst_rate.value is None  # nothing is filled in from it


def _rates_only(*lines: tuple[str, str], igst: str, taxable: str, **charges: str) -> set[str]:
    """Lines that print a rate (or had one typed in) but no tax of their own."""
    inv = ExtractedInvoice(items=[_line(i, tv, rate) for i, (tv, rate) in enumerate(lines, 1)])
    t = inv.totals
    t.taxable_amount, t.igst = _f(taxable), _f(igst)
    for name, v in charges.items():
        setattr(t, name, _f(v))
    t.grand_total = _f(str(sum(map(Decimal, (taxable, igst, *(v for k, v in charges.items() if k == "freight"))))))
    validate_invoice(inv)
    return _codes(inv)


def test_one_rate_typed_on_every_line_of_a_mixed_bill_is_flagged() -> None:
    code = "line_rates_tax_mismatch"
    # the bill charges 5% on 1,000 and 18% on 2,000
    assert code not in _rates_only(("1000.00", "5"), ("2000.00", "18"), igst="410.00", taxable="3000.00")
    assert code in _rates_only(("1000.00", "18"), ("2000.00", "18"), igst="410.00", taxable="3000.00")


def test_the_rates_check_allows_rounding_taxed_freight_and_a_discount_on_the_bill() -> None:
    code = "line_rates_tax_mismatch"
    assert code not in _rates_only(("1000.00", "5"), ("2003.00", "18"), igst="411.00", taxable="3003.00")
    assert code not in _rates_only(("1000.00", "18"), igst="225.00", taxable="1000.00", freight="250.00")
    assert code not in _rates_only(("1000.00", "18"), igst="180.00", taxable="1000.00", freight="250.00")
    assert code not in _rates_only(("1000.00", "18"), igst="162.00", taxable="900.00")
