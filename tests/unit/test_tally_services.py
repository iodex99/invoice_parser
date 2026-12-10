"""Service bills, TDS, exports, reverse charge and foreign-currency parties in Tally vouchers (synthetic data)."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from pathlib import Path

from invoice_engine.classify import CompanyProfile, VoucherCategory, classify
from invoice_engine.models import DocumentType, ExtractedInvoice, Field, LineItem, Method
from openpyxl import load_workbook
from tally_templates.vouchers import LedgerMapping, TdsNature, TdsParty, build_voucher
from tally_templates.writer import verify_accounting_workbook, write_accounting_workbook

OURS = "27AAPFU0939F1ZV"
VENDOR = "27AAGCB7383J1Z5"
US = CompanyProfile("Alpha Traders Pvt Ltd", gstins=[OURS])


def f(v: object) -> Field:  # type: ignore[type-arg]
    return Field.found(v, str(v), Method.USER)


def bill(
    lines: list[tuple[str, str, str, str]],  # description, HSN/SAC, taxable, GST rate
    *,
    supplier: str = "Desai & Co",
    supplier_gstin: str | None = VENDOR,
    buyer: str = "Alpha Traders Pvt Ltd",
    buyer_gstin: str | None = OURS,
    intra: bool = True,
    reverse_charge: bool = False,
    country: str | None = None,
) -> ExtractedInvoice:
    inv = ExtractedInvoice()
    inv.document.document_type = f(DocumentType.TAX_INVOICE)
    inv.document.invoice_number = f("B/26-27/0042")
    inv.document.invoice_date = f(date(2026, 11, 20))
    if reverse_charge:
        inv.document.reverse_charge = f(True)
    inv.supplier.legal_name = f(supplier)
    if supplier_gstin:
        inv.supplier.gstin = f(supplier_gstin)
    inv.buyer.legal_name = f(buyer)
    if buyer_gstin:
        inv.buyer.gstin = f(buyer_gstin)
    if country:
        inv.buyer.country = f(country)
    taxable = tax = Decimal(0)
    for i, (desc, code, amount, rate) in enumerate(lines, start=1):
        it = LineItem(index=i)
        it.description, it.hsn_sac = f(desc), f(code)
        it.quantity, it.rate, it.uom = f(Decimal(1)), f(Decimal(amount)), f("NOS")
        it.taxable_value, it.gst_rate = f(Decimal(amount)), f(Decimal(rate))
        inv.items.append(it)
        taxable += Decimal(amount)
        if not reverse_charge:
            tax += Decimal(amount) * Decimal(rate) / 100
    inv.totals.taxable_amount = f(taxable)
    if tax:
        if intra:
            inv.totals.cgst, inv.totals.sgst = f(tax / 2), f(tax / 2)
        else:
            inv.totals.igst = f(tax)
    inv.totals.grand_total = f(taxable + tax)
    return inv


def mapping(**kw: object) -> LedgerMapping:
    base: dict[str, object] = {
        "purchase_ledger": "Purchase Account - Local GST",
        "input_cgst": "CGST",
        "input_sgst": "SGST",
        "input_igst": "IGST",
        "purchase_ledger_by_sac": {"998221": "Professional & Legal Fees", "996511": "Freight Inward"},
        "deduct_tds": True,
        "tds_natures": {
            "Fees for Professional Services": TdsNature(
                ledger="TDS Payable - Professional Fees", section="393(1)", rate=Decimal(10), limit=Decimal(50000)
            )
        },
        "tds_nature_by_ledger": {"Professional & Legal Fees": "Fees for Professional Services"},
        "tds_parties": {"Desai & Co": TdsParty(deductee="Firm - Resident", has_pan=True)},
        "use_inventory": True,
    }
    base.update(kw)
    return LedgerMapping.model_validate(base)


def sides(v) -> dict[str, tuple[str, Decimal]]:  # type: ignore[no-untyped-def]
    return {e.ledger: (e.dr_cr, e.amount) for e in v.entries}


def test_a_service_bill_goes_to_its_expense_ledger_and_tds_is_deducted() -> None:
    inv = bill([("Statutory audit FY 2025-26", "998221", "75000", "18")])
    r = build_voucher(inv, classify(inv, US), mapping())
    assert r.ok, r.issues
    v = r.voucher
    assert v is not None and v.balanced and v.change_mode == "Accounting Invoice"
    s = sides(v)
    assert s["Professional & Legal Fees"] == ("Dr", Decimal("75000.00"))
    assert s["CGST"] == ("Dr", Decimal("6750.00")) and s["SGST"] == ("Dr", Decimal("6750.00"))
    assert s["TDS Payable - Professional Fees"] == ("Cr", Decimal("7500.00"))
    assert s["Desai & Co"] == ("Cr", Decimal("81000.00"))  # 88,500 less 7,500 deducted
    assert v.narration and "TDS u/s 393(1) @10% on 75000.00" in v.narration


def test_tds_within_the_limit_is_not_deducted_and_says_why() -> None:
    inv = bill([("Tax consultation", "998221", "20000", "18")])
    r = build_voucher(inv, classify(inv, US), mapping())
    assert r.voucher is not None and "TDS Payable - Professional Fees" not in sides(r.voucher)
    assert [i.code for i in r.issues] == ["tds_within_limit"] and r.issues[0].severity == "warning"


def test_tds_is_left_to_the_reviewer_when_the_masters_leave_a_choice() -> None:
    two_rates = TdsNature(ledger="TDS Payable - Professional Fees", rate=Decimal(10), other_rate=Decimal(2))
    m = mapping(tds_natures={"Fees for Professional Services": two_rates})
    inv = bill([("Statutory audit", "998221", "75000", "18")])
    r = build_voucher(inv, classify(inv, US), m)
    assert [i.code for i in r.issues] == ["tds_rate_unclear"]
    # a party without TDS on, or TDS turned off, deducts nothing
    for m in (mapping(tds_parties={}), mapping(deduct_tds=False)):
        r = build_voucher(inv, classify(inv, US), m)
        assert r.ok and r.voucher is not None and "TDS Payable - Professional Fees" not in sides(r.voucher)


def test_goods_and_a_service_on_one_bill() -> None:
    inv = bill([("Laptop 15.6 inch", "8471", "48000", "18"), ("Statutory audit", "998221", "75000", "18")])
    r = build_voucher(inv, classify(inv, US), mapping())
    assert r.ok, r.issues
    v = r.voucher
    assert v is not None and v.change_mode == "Item Invoice"
    goods = next(e for e in v.entries if e.ledger == "Purchase Account - Local GST")
    fees = next(e for e in v.entries if e.ledger == "Professional & Legal Fees")
    assert goods.amount == Decimal("48000.00") and [a.stock_item for a in goods.items] == ["Laptop 15.6 inch"]
    assert fees.amount == Decimal("75000.00") and fees.items == []
    assert sides(v)["TDS Payable - Professional Fees"][1] == Decimal("7500.00")  # on the service only


def test_reverse_charge_bill_is_marked_and_written(tmp_path: Path) -> None:
    inv = bill(
        [("Freight Bhiwandi to Andheri", "996511", "12000", "5")],
        supplier="Shree Krishna Roadlines",
        supplier_gstin=None,
        reverse_charge=True,
    )
    cls = classify(inv, US)
    assert cls.category == VoucherCategory.PURCHASE
    r = build_voucher(inv, cls, mapping())
    assert r.ok, r.issues
    v = r.voucher
    assert v is not None and v.reverse_charge
    assert sides(v) == {
        "Shree Krishna Roadlines": ("Cr", Decimal("12000.00")),
        "Freight Inward": ("Dr", Decimal("12000.00")),
    }
    out = tmp_path / "rcm.xlsx"
    write_accounting_workbook([v], out)
    assert verify_accounting_workbook(out, [v]).passed
    ws = load_workbook(out)["Accounting Voucher"]
    headers = [c.value for c in ws[1]]
    assert ws.cell(row=2, column=headers.index("Applicable for Reverse Charge") + 1).value == "Yes"


def test_an_export_sale_uses_the_export_ledger() -> None:
    inv = bill(
        [("Smartphone 6.5 inch", "8517", "250000", "0")],
        supplier="Alpha Traders Pvt Ltd",
        supplier_gstin=OURS,
        buyer="Gulf Gadgets Trading LLC",
        buyer_gstin=None,
        country="United Arab Emirates",
    )
    m = mapping(sales_ledger_exempt="Sales Exempt", sales_ledger_export="Export Sales - Under LUT")
    r = build_voucher(inv, classify(inv, US), m)
    assert r.ok, r.issues
    assert r.voucher is not None and sides(r.voucher)["Export Sales - Under LUT"] == ("Cr", Decimal("250000.00"))
    # a party ledger kept in dollars cannot be written: the template has no currency columns
    m = mapping(foreign_currency_ledgers={"Gulf Gadgets Trading LLC": "$"})
    r = build_voucher(inv, classify(inv, US), m)
    assert r.voucher is None and [i.code for i in r.issues] == ["foreign_currency_party"]
