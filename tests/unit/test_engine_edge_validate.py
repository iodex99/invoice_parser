"""Validation edge cases: tax-head consistency, tolerances, reverse charge, bill of supply, amount in words."""

from datetime import date
from decimal import Decimal

from invoice_engine.models import DocumentType, ExtractedInvoice, Field, FieldStatus, Method
from invoice_engine.validate import validate_invoice

M = Method.PDF_TEXT
TODAY = date(2025, 6, 1)


def _inv(dtype: DocumentType = DocumentType.TAX_INVOICE, **totals: str) -> ExtractedInvoice:
    inv = ExtractedInvoice()
    d = inv.document
    d.document_type = Field.found(dtype, dtype.value, M)
    d.invoice_number = Field.found("A/1", "A/1", M)
    d.invoice_date = Field.found(date(2025, 5, 1), "01-05-2025", M)
    inv.supplier.gstin = Field.found("27AAPFU0939F1ZV", "27AAPFU0939F1ZV", M)
    inv.supplier.legal_name = Field.found("Alpha", "Alpha", M)
    inv.buyer.legal_name = Field.found("Beta", "Beta", M)
    for name, raw in totals.items():
        setattr(inv.totals, name, Field.found(Decimal(raw), raw, M))
    return inv


def _codes(inv: ExtractedInvoice) -> set[str]:
    return {i.code for i in inv.issues}


def test_cgst_with_zero_sgst_is_flagged() -> None:
    inv = _inv(taxable_amount="1000", cgst="90", sgst="0", grand_total="1090")
    validate_invoice(inv, today=TODAY)
    assert "cgst_sgst_unequal" in _codes(inv)


def test_cgst_with_zero_sgst_and_matching_utgst_is_not_flagged() -> None:
    inv = _inv(taxable_amount="1000", cgst="90", sgst="0", utgst="90", grand_total="1180")
    validate_invoice(inv, today=TODAY)
    assert "cgst_sgst_unequal" not in _codes(inv)


def test_grand_total_tolerance_boundary_is_inclusive() -> None:
    at = _inv(taxable_amount="1000", igst="180", grand_total="1181.00")
    validate_invoice(at, today=TODAY)
    assert "grand_total_mismatch" not in _codes(at) and "implied_round_off" in _codes(at)
    over = _inv(taxable_amount="1000", igst="180", grand_total="1181.01")
    validate_invoice(over, today=TODAY)
    assert "grand_total_mismatch" in _codes(over)


def test_future_date_grace_boundary() -> None:
    tomorrow = _inv(taxable_amount="1000", igst="180", grand_total="1180")
    tomorrow.document.invoice_date = Field.found(date(2025, 6, 2), "02-06-2025", M)
    validate_invoice(tomorrow, today=TODAY)
    assert "future_date" not in _codes(tomorrow)
    later = _inv(taxable_amount="1000", igst="180", grand_total="1180")
    later.document.invoice_date = Field.found(date(2025, 6, 3), "03-06-2025", M)
    validate_invoice(later, today=TODAY)
    assert "future_date" in _codes(later)


def test_reverse_charge_total_without_tax_is_explained_not_called_an_arithmetic_error() -> None:
    inv = _inv(taxable_amount="1000", igst="180", grand_total="1000")
    inv.document.reverse_charge = Field.found(True, "Yes", M)
    validate_invoice(inv, today=TODAY)
    codes = _codes(inv)
    assert "grand_total_mismatch" not in codes
    assert "reverse_charge_total_excludes_tax" in codes
    assert any(i.severity == "warning" for i in inv.issues if i.code == "reverse_charge_total_excludes_tax")
    assert inv.totals.grand_total.value == Decimal("1000")  # nothing altered


def test_total_without_tax_is_still_an_error_when_not_reverse_charge() -> None:
    inv = _inv(taxable_amount="1000", igst="180", grand_total="1000")
    validate_invoice(inv, today=TODAY)
    assert "grand_total_mismatch" in _codes(inv)


def test_reverse_charge_invoice_including_tax_reconciles_normally() -> None:
    inv = _inv(taxable_amount="1000", igst="180", grand_total="1180")
    inv.document.reverse_charge = Field.found(True, "Yes", M)
    validate_invoice(inv, today=TODAY)
    assert not {"grand_total_mismatch", "reverse_charge_total_excludes_tax"} & _codes(inv)


def test_an_unregistered_supplier_under_reverse_charge_is_reviewed_not_blocked() -> None:
    inv = _inv(taxable_amount="12000", grand_total="12000")
    inv.supplier.gstin = Field()
    inv.document.reverse_charge = Field.found(True, "Yes", M)
    validate_invoice(inv, today=TODAY)
    missing = [i for i in inv.issues if i.fields == ["supplier.gstin"]]
    assert [(i.code, i.severity) for i in missing] == [("missing_field", "warning")]
    assert "unregistered" in missing[0].message
    # without reverse charge a tax invoice still needs the supplier's GSTIN
    plain = _inv(taxable_amount="12000", grand_total="12000")
    plain.supplier.gstin = Field()
    validate_invoice(plain, today=TODAY)
    assert [(i.severity) for i in plain.issues if i.fields == ["supplier.gstin"]] == ["error"]


def test_bill_of_supply_charging_tax_is_flagged() -> None:
    inv = _inv(DocumentType.BILL_OF_SUPPLY, taxable_amount="1000", cgst="90", sgst="90", grand_total="1180")
    validate_invoice(inv, today=TODAY)
    assert "tax_on_bill_of_supply" in _codes(inv)


def test_bill_of_supply_without_tax_is_clean() -> None:
    inv = _inv(DocumentType.BILL_OF_SUPPLY, taxable_amount="1000", cgst="0", grand_total="1000")
    validate_invoice(inv, today=TODAY)
    assert "tax_on_bill_of_supply" not in _codes(inv)


def test_words_differing_by_one_rupee_from_a_whole_total_is_a_mismatch() -> None:
    inv = _inv(taxable_amount="1000", igst="180", grand_total="1181")
    inv.totals.grand_total.status = FieldStatus.UNCERTAIN
    inv.totals.amount_in_words_value = Field.found(Decimal("1180"), "One Thousand One Hundred Eighty", M)
    validate_invoice(inv, today=TODAY)
    assert "amount_in_words_mismatch" in _codes(inv)
    assert inv.totals.grand_total.status != FieldStatus.OK


def test_words_of_the_rounded_total_are_not_a_mismatch() -> None:
    inv = _inv(taxable_amount="1000.56", igst="180", grand_total="1180.56")
    inv.totals.amount_in_words_value = Field.found(Decimal("1181"), "One Thousand One Hundred Eighty One", M)
    validate_invoice(inv, today=TODAY)
    assert "amount_in_words_mismatch" not in _codes(inv)


def test_words_without_paise_do_not_confirm_an_uncertain_total_with_paise() -> None:
    inv = _inv(taxable_amount="1000.56", igst="180", grand_total="1180.56")
    inv.totals.grand_total.status = FieldStatus.UNCERTAIN
    inv.totals.amount_in_words_value = Field.found(Decimal("1180"), "One Thousand One Hundred Eighty", M)
    validate_invoice(inv, today=TODAY)
    assert inv.totals.grand_total.status == FieldStatus.UNCERTAIN


def test_words_equal_to_an_uncertain_total_confirm_it() -> None:
    inv = _inv(taxable_amount="1000", igst="180", grand_total="1180")
    inv.totals.grand_total.status = FieldStatus.UNCERTAIN
    inv.totals.amount_in_words_value = Field.found(Decimal("1180"), "One Thousand One Hundred Eighty", M)
    validate_invoice(inv, today=TODAY)
    assert inv.totals.grand_total.status == FieldStatus.OK


def test_unequal_cgst_and_sgst_are_both_left_for_review() -> None:
    """A blurred photo lost the decimal point of SGST (928.73 read as 92873); neither half may stay OK."""
    from invoice_engine.models import FieldStatus

    inv = _inv(taxable_amount="11623.75", cgst="928.73", sgst="92873", grand_total="13481")
    validate_invoice(inv, today=TODAY)
    assert inv.totals.cgst.status == FieldStatus.UNCERTAIN
    assert inv.totals.sgst.status == FieldStatus.UNCERTAIN
    assert inv.totals.sgst.value is not None and str(inv.totals.sgst.value) == "92873"  # flagged, never changed
