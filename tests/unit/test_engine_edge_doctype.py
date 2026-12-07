"""Document-type detection: header reference fields must not override the document's own title."""

import pytest
from invoice_engine.doctype import classify_title
from invoice_engine.models import DocumentType


@pytest.mark.parametrize(
    "title",
    [
        "TAX INVOICE\nInvoice No: A/1   Purchase Order No: PO-77",
        "TAX INVOICE\nInvoice No: A/1   PO No. 4500012",
        "TAX INVOICE\nInvoice No: A/1\nP.O. No: 4500012",
        "TAX INVOICE\nDelivery Challan No: DC-12   Date: 01-04-2025",
        "TAX INVOICE\nDelivery Challan Date: 01-04-2025",
        "TAX INVOICE\nQuotation Ref: Q-5",
        "TAX INVOICE\nSales Order No: SO-5",
        "TAX INVOICE\nEstimate No. 55",
        "TAX INVOICE\nAgainst Proforma Invoice No. PI-9",
        "TAX INVOICE\nOrder Confirmation No: OC-3",
        "Tax Invoice cum Delivery Challan",
        "TAX INVOICE-CUM-CHALLAN",
    ],
)
def test_reference_fields_do_not_override_tax_invoice_title(title: str) -> None:
    dtype, weight, _ = classify_title(title, "")
    assert dtype == DocumentType.TAX_INVOICE
    assert weight >= 8


@pytest.mark.parametrize(
    ("title", "expected"),
    [
        ("PROFORMA INVOICE\nProforma Invoice No: PI-1", DocumentType.PROFORMA),
        ("PROFORMA\nInvoice No: PI-1", DocumentType.PROFORMA),
        ("Pro-forma Invoice", DocumentType.PROFORMA),
        ("QUOTATION\nQuotation No: Q-1", DocumentType.QUOTATION),
        ("PURCHASE ORDER\nPO No: 4500012", DocumentType.PURCHASE_ORDER),
        ("DELIVERY CHALLAN\nChallan No: 5", DocumentType.DELIVERY_CHALLAN),
        ("BILL OF SUPPLY\nInvoice No: B-1", DocumentType.BILL_OF_SUPPLY),
        ("CREDIT NOTE\nCredit Note No: CN-1\nOriginal Tax Invoice No: A/1", DocumentType.CREDIT_NOTE),
        ("DEBIT NOTE\nDebit Note No: DN-1", DocumentType.DEBIT_NOTE),
    ],
)
def test_real_titles_still_win(title: str, expected: DocumentType) -> None:
    assert classify_title(title, "")[0] == expected


def test_proforma_reference_alone_does_not_make_an_invoice_a_proforma() -> None:
    dtype, _, _ = classify_title("INVOICE\nInvoice No: 12   Proforma Ref: PI-9", "")
    assert dtype == DocumentType.INVOICE
