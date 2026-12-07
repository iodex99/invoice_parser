"""Line-level checks use the review screen's field paths, and lines a reviewer removed are ignored."""

from decimal import Decimal

from invoice_engine.models import ExtractedInvoice, Field, LineItem, Method
from invoice_engine.validate import validate_invoice


def _line(index: int, qty: str, rate: str, amount: str) -> LineItem:
    it = LineItem(index=index)
    it.description = Field.found(f"Item {index}", f"Item {index}", Method.PDF_TEXT)
    it.quantity = Field.found(Decimal(qty), qty, Method.PDF_TEXT)
    it.rate = Field.found(Decimal(rate), rate, Method.PDF_TEXT)
    it.taxable_value = Field.found(Decimal(amount), amount, Method.PDF_TEXT)
    return it


def _codes(inv: ExtractedInvoice) -> dict[str, list[str]]:
    return {i.code: i.fields for i in inv.issues}


def test_line_issue_points_at_the_edit_path() -> None:
    inv = ExtractedInvoice(items=[_line(1, "2", "50", "100"), _line(2, "3", "10", "99")])
    validate_invoice(inv)
    fields = _codes(inv)["line_amount_mismatch"]
    # list position 1 (the second line), in the same "items.N.field" form the review screen edits
    assert fields == ["items.1.quantity", "items.1.rate", "items.1.taxable_value"]


def test_removed_line_is_ignored_but_kept() -> None:
    bad = _line(2, "3", "10", "99")
    bad.removed = True
    inv = ExtractedInvoice(items=[_line(1, "2", "50", "100"), bad])
    inv.totals.taxable_amount = Field.found(Decimal("100"), "100", Method.PDF_TEXT)
    validate_invoice(inv)
    codes = _codes(inv)
    assert "line_amount_mismatch" not in codes
    assert "taxable_sum_mismatch" not in codes, codes  # 100 printed = the one line left
    assert inv.active_items == [inv.items[0]]
    # the removed line keeps what was read, with its evidence
    assert inv.items[1].taxable_value.value == Decimal("99") and inv.items[1].taxable_value.evidence is not None
