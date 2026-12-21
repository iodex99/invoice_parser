from __future__ import annotations

import shutil
from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest
from invoice_engine.classify import CompanyProfile, Perspective, VoucherCategory, classify
from invoice_engine.models import DocumentType, ExtractedInvoice, Field, LineItem, Method
from openpyxl import load_workbook
from tally_templates.package import ExportItem, PackageVerificationError, build_export_workbook
from tally_templates.registry import TemplateError, template_spec, templates_dir, verify_template_file
from tally_templates.vouchers import LedgerMapping, build_voucher
from tally_templates.writer import verify_accounting_workbook, write_accounting_workbook

SELLER_GSTIN = "27AAPFU0939F1ZV"  # valid checksum, used as "our company" in sales tests
BUYER_GSTIN = "29AAGCB7383J1Z4"


def f(v: object) -> Field:  # type: ignore[type-arg]
    return Field.found(v, str(v), Method.USER)


def D(s: str) -> Decimal:
    return Decimal(s)


def make_invoice(
    *,
    doc_type: DocumentType = DocumentType.TAX_INVOICE,
    supplier_gstin: str = SELLER_GSTIN,
    buyer_gstin: str = BUYER_GSTIN,
    items: list[tuple[str, str, str, str, str]] | None = None,  # desc, qty, rate, taxable, gst rate
    cgst: str = "0",
    sgst: str = "0",
    igst: str = "0",
    freight: str = "0",
    round_off: str = "0",
    grand: str | None = None,
) -> ExtractedInvoice:
    inv = ExtractedInvoice()
    inv.document.document_type = f(doc_type)
    inv.document.invoice_number = f("INV/25-26/0001")
    inv.document.invoice_date = f(date(2025, 6, 15))
    inv.supplier.legal_name = f("Alpha Traders Pvt Ltd")
    inv.supplier.gstin = f(supplier_gstin)
    inv.supplier.address_lines = ["12 MG Road", "Pune - 411001"]
    inv.supplier.state = f("Maharashtra")
    inv.buyer.legal_name = f("Beta Retail LLP")
    inv.buyer.gstin = f(buyer_gstin)
    inv.buyer.address_lines = ["4 Brigade Road", "Bengaluru - 560001"]
    inv.buyer.state = f("Karnataka")
    inv.buyer.pincode = f("560001")
    items = items or [("Widget", "10", "100.00", "1000.00", "18")]
    for i, (desc, qty, rate, taxable, gst) in enumerate(items, start=1):
        it = LineItem(index=i)
        it.description, it.quantity, it.rate = f(desc), f(D(qty)), f(D(rate))
        it.taxable_value, it.gst_rate, it.uom = f(D(taxable)), f(D(gst)), f("NOS")
        inv.items.append(it)
    t = inv.totals
    taxable = sum(D(x[3]) for x in items)
    t.taxable_amount = f(taxable)
    for name, val in (("cgst", cgst), ("sgst", sgst), ("igst", igst), ("freight", freight), ("round_off", round_off)):
        if D(val):
            setattr(t, name, f(D(val)))
    total = taxable + D(cgst) + D(sgst) + D(igst) + D(freight) + D(round_off)
    t.grand_total = f(D(grand) if grand else total)
    return inv


SELLER = CompanyProfile("Alpha Traders Private Limited", gstins=[SELLER_GSTIN])
BUYER = CompanyProfile("Beta Retail LLP", gstins=[BUYER_GSTIN])


# ------------------------------------------------------------------------------------------ classification
def test_classify_by_gstin() -> None:
    inv = make_invoice(igst="180.00")
    assert classify(inv, SELLER).category == VoucherCategory.SALES
    c = classify(inv, BUYER)
    assert c.category == VoucherCategory.PURCHASE and c.perspective == Perspective.BUYER and not c.needs_review


def test_classify_by_pan_other_registration() -> None:
    other_reg = CompanyProfile("Alpha", gstins=["29AAPFU0939F1ZV"[:14] + "X"], pans=["AAPFU0939F"])
    c = classify(make_invoice(igst="180.00"), other_reg)
    assert c.category == VoucherCategory.SALES and c.confidence == pytest.approx(0.90)


def test_classify_name_only_needs_review() -> None:
    c = classify(make_invoice(igst="180.00"), CompanyProfile("Beta Retail"))
    assert c.category == VoucherCategory.PURCHASE and c.needs_review


def test_classify_unrelated_company() -> None:
    c = classify(make_invoice(igst="180.00"), CompanyProfile("Gamma Exports", gstins=["07AAACR5055K1Z9"]))
    assert c.category is None and c.needs_review and "another client" in (c.reason or "")


def test_a_file_that_is_not_a_bill_says_so_in_plain_words() -> None:
    blank = classify(make_invoice(doc_type=DocumentType.UNKNOWN, igst="180.00"), BUYER)
    assert blank.category is None and blank.needs_review
    assert blank.reason == "No invoice was found in this file; it is left out of the export."
    quote = classify(make_invoice(doc_type=DocumentType.QUOTATION, igst="180.00"), BUYER)
    assert quote.reason == "This looks like a quotation, not a bill to enter in Tally; it is left out of the export."


def test_same_gstin_both_sides_is_a_conflict() -> None:
    c = classify(make_invoice(buyer_gstin=SELLER_GSTIN, igst="180.00"), SELLER)
    assert c.category is None and c.needs_review


@pytest.mark.parametrize(
    "dt", [DocumentType.QUOTATION, DocumentType.PURCHASE_ORDER, DocumentType.STATEMENT, DocumentType.PROFORMA]
)
def test_non_vouchers_excluded(dt: DocumentType) -> None:
    c = classify(make_invoice(doc_type=dt, igst="180.00"), SELLER)
    assert c.category is None and "not a bill to enter in Tally" in (c.reason or "")


def test_credit_note_both_directions() -> None:
    inv = make_invoice(doc_type=DocumentType.CREDIT_NOTE, igst="180.00")
    assert classify(inv, SELLER).category == VoucherCategory.CREDIT_NOTE
    assert classify(inv, BUYER).category == VoucherCategory.DEBIT_NOTE  # received credit note -> debit note


def test_debit_note_requires_decision() -> None:
    c = classify(make_invoice(doc_type=DocumentType.DEBIT_NOTE, igst="180.00"), SELLER)
    assert c.category is None and c.suggested_category == VoucherCategory.SALES


# ------------------------------------------------------------------------------------------ vouchers
def _sides(v) -> dict[str, tuple[str, Decimal]]:  # type: ignore[no-untyped-def]
    return {e.ledger: (e.dr_cr, e.amount) for e in v.entries}


def test_sales_interstate_entries() -> None:
    inv = make_invoice(igst="180.00")
    r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
    assert r.ok, r.issues
    s = _sides(r.voucher)
    assert s["Beta Retail LLP"] == ("Dr", D("1180.00"))
    assert s["Interstate Sales @18%"] == ("Cr", D("1000.00"))
    assert s["Output IGST @18%"] == ("Cr", D("180.00"))
    assert r.voucher.balanced and r.voucher.number == "INV/25-26/0001"


def test_purchase_intrastate_multi_rate_freight_round_off() -> None:
    items = [("A", "1", "1000.00", "1000.00", "18"), ("B", "2", "250.00", "500.00", "5")]
    # tax: 1000*18% = 180 (+ freight 100*18% = 18) ; 500*5% = 25  -> total 223 -> 111.50 + 111.50
    inv = make_invoice(
        supplier_gstin=BUYER_GSTIN,
        buyer_gstin=SELLER_GSTIN,
        items=items,
        cgst="111.50",
        sgst="111.50",
        freight="100.00",
        round_off="0.00",
    )
    inv.totals.round_off = Field()
    inv.totals.grand_total = f(D("1823.00"))
    r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
    assert r.ok, r.issues
    s = _sides(r.voucher)
    party = r.voucher.party_entry
    assert party.ledger == "Alpha Traders Pvt Ltd" and party.dr_cr == "Cr" and party.amount == D("1823.00")
    assert s["Purchase @18%"] == ("Dr", D("1000.00"))
    assert s["Purchase @5%"] == ("Dr", D("500.00"))
    assert s["Freight Charges"] == ("Dr", D("100.00"))
    assert s["Input CGST @9%"] == ("Dr", D("99.00"))
    assert s["Input SGST @9%"] == ("Dr", D("99.00"))
    assert s["Input CGST @2.5%"] == ("Dr", D("12.50"))
    assert r.voucher.reference_no == "INV/25-26/0001" and r.voucher.number == "INV/25-26/0001"
    assert r.voucher.balanced


def test_round_off_direction() -> None:
    inv = make_invoice(igst="180.40", round_off="-0.40", grand="1180.00")
    r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
    assert r.ok and _sides(r.voucher)["Round Off"] == ("Dr", D("0.40"))
    inv = make_invoice(igst="179.60", round_off="0.40", grand="1180.00")
    r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
    assert r.ok and _sides(r.voucher)["Round Off"] == ("Cr", D("0.40"))


def test_credit_note_is_mirror_of_sales() -> None:
    inv = make_invoice(doc_type=DocumentType.CREDIT_NOTE, igst="180.00")
    r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
    s = _sides(r.voucher)
    assert (
        s["Beta Retail LLP"][0] == "Cr" and s["Interstate Sales @18%"][0] == "Dr" and s["Output IGST @18%"][0] == "Dr"
    )
    assert r.voucher.voucher_type_name == "Credit Note"


def test_received_credit_note_as_debit_note() -> None:
    inv = make_invoice(doc_type=DocumentType.CREDIT_NOTE, igst="180.00")
    r = build_voucher(inv, classify(inv, BUYER), LedgerMapping())
    s = _sides(r.voucher)
    assert (
        s["Alpha Traders Pvt Ltd"][0] == "Dr"
        and s["Interstate Purchase @18%"][0] == "Cr"
        and s["Input IGST @18%"][0] == "Cr"
    )
    assert r.voucher.voucher_type_name == "Debit Note" and r.voucher.supplier_note_no == "INV/25-26/0001"


def test_unexplained_difference_is_refused() -> None:
    inv = make_invoice(igst="180.00", grand="1190.00")
    r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
    assert not r.ok and r.issues[0].code == "unbalanced"


def test_mixed_igst_and_cgst_refused() -> None:
    inv = make_invoice(igst="90.00", cgst="45.00", sgst="45.00")
    r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
    assert not r.ok and r.issues[0].code == "mixed_tax"


def test_mapping_overrides_and_inventory() -> None:
    inv = make_invoice(igst="180.00")
    m = LedgerMapping(
        use_inventory=True,
        overrides={"sales_interstate:18": "Sales - Interstate 18"},
        stock_item_by_description={"Widget": "WIDGET-01"},
    )
    r = build_voucher(inv, classify(inv, SELLER), m)
    sales = next(e for e in r.voucher.entries if e.role == "sales_ledger")
    assert sales.ledger == "Sales - Interstate 18"
    assert sales.items[0].stock_item == "WIDGET-01" and sales.items[0].unit == "Nos"
    assert r.voucher.change_mode == "Item Invoice"


def test_local_override_does_not_name_an_interstate_sale() -> None:
    inv = make_invoice(igst="180.00")  # interstate
    local_only = LedgerMapping(overrides={"sales:18": "Local Sales 18%"})
    r = build_voucher(inv, classify(inv, SELLER), local_only)
    assert next(e for e in r.voucher.entries if e.role == "sales_ledger").ledger == "Interstate Sales @18%"
    # with no separate interstate ledger, the local names serve both
    one_ledger = LedgerMapping(overrides={"sales:18": "Sales 18%"}, sales_ledger_interstate=None)
    r = build_voucher(inv, classify(inv, SELLER), one_ledger)
    assert next(e for e in r.voucher.entries if e.role == "sales_ledger").ledger == "Sales 18%"


# ------------------------------------------------------------------------------------------ writer
def _vouchers() -> list:  # type: ignore[type-arg]
    a = make_invoice(igst="180.00")
    b = make_invoice(items=[("X", "1", "500.00", "500.00", "12")], igst="60.00")
    b.document.invoice_number = f("INV/25-26/0002")
    return [build_voucher(i, classify(i, SELLER), LedgerMapping(use_inventory=True)).voucher for i in (a, b)]


def test_written_workbook_verifies(tmp_path: Path) -> None:
    vs = _vouchers()
    out = tmp_path / "out.xlsx"
    res = write_accounting_workbook(vs, out)
    rep = verify_accounting_workbook(out, vs)
    assert rep.passed, rep.failures()
    ws = load_workbook(out)["Accounting Voucher"]
    headers = [c.value for c in ws[1]]
    spec = template_spec("accounting_vouchers")
    assert tuple(headers[:14]) == spec.base_columns
    assert all(h in spec.readme_fields for h in headers[14:])
    assert res.vouchers == 2
    assert ws.cell(row=2, column=1).number_format == "d-mmm-yy"


def test_formula_injection_is_neutralised(tmp_path: Path) -> None:
    inv = make_invoice(igst="180.00")
    inv.buyer.legal_name = f('=HYPERLINK("http://x","y")')
    inv.buyer.address_lines = ["=cmd|' /C calc'!A0", "+1+1", "@SUM(A1)"]
    v = build_voucher(inv, classify(inv, SELLER), LedgerMapping()).voucher
    out = tmp_path / "inj.xlsx"
    res = write_accounting_workbook([v], out)
    wb = load_workbook(out)
    ws = wb["Accounting Voucher"]
    for row in ws.iter_rows(min_row=2):
        for c in row:
            assert c.data_type != "f", c.coordinate
    ledger = ws.cell(row=2, column=6).value
    assert ledger == '=HYPERLINK("http://x","y")'  # ledger names are kept exact, but stored as text
    assert ws.cell(row=2, column=4).value.startswith(" =")  # free text is prefixed
    assert res.warnings
    assert verify_accounting_workbook(out, [v]).passed


def test_modified_template_is_refused(tmp_path: Path) -> None:
    spec = template_spec("accounting_vouchers")
    shutil.copy(templates_dir() / spec.file, tmp_path / spec.file)
    with (tmp_path / spec.file).open("ab") as fh:
        fh.write(b"\0")
    with pytest.raises(TemplateError):
        verify_template_file(spec, tmp_path)


def test_original_template_untouched_after_export(tmp_path: Path) -> None:
    spec = template_spec("accounting_vouchers")
    write_accounting_workbook(_vouchers(), tmp_path / "x.xlsx")
    verify_template_file(spec)  # still byte-identical to the audited version


# ------------------------------------------------------------------------------------------ export workbook
def test_export_is_one_verified_workbook(tmp_path: Path) -> None:
    import hashlib

    vs = _vouchers()
    items = [ExportItem(f"doc{i}", f"file{i}.pdf", SELLER_GSTIN, v) for i, v in enumerate(vs)]
    bad = make_invoice(igst="180.00", grand="9999.00")
    br = build_voucher(bad, classify(bad, SELLER), LedgerMapping())
    items.append(ExportItem("doc9", "bad.pdf", SELLER_GSTIN, br.voucher, br.issues))
    out = tmp_path / "Tally.xlsx"
    summary = build_export_workbook(items, out)
    assert summary.exported == 2 and summary.excluded == 1
    assert [p.name for p in tmp_path.iterdir()] == ["Tally.xlsx"]  # one file, no leftovers
    [wb_info] = summary.workbooks
    assert wb_info.vouchers == 2 and wb_info.verification.passed
    assert wb_info.sha256 == hashlib.sha256(out.read_bytes()).hexdigest()
    # the workbook keeps the template's own sheets: nothing is added for the app's notes
    spec = template_spec("accounting_vouchers")
    assert load_workbook(out).sheetnames == load_workbook(templates_dir() / spec.file).sheetnames
    assert "Interstate Sales @18%" in summary.masters["Ledger"]


def test_vouchers_of_different_types_share_the_workbook(tmp_path: Path) -> None:
    sale = make_invoice(igst="180.00")  # Alpha Traders sells to Beta Retail
    purchase = make_invoice(supplier_gstin=BUYER_GSTIN, buyer_gstin=SELLER_GSTIN, igst="180.00")  # and buys from it
    items = []
    for i, inv in enumerate((sale, purchase)):
        r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
        assert r.voucher is not None, r.issues
        items.append(ExportItem(f"doc{i}", f"file{i}.pdf", SELLER_GSTIN, r.voucher, r.issues))
    assert len({it.voucher.voucher_type_name for it in items if it.voucher}) == 2
    summary = build_export_workbook(items, tmp_path / "Tally.xlsx")
    assert summary.exported == 2 and summary.workbooks[0].verification.passed


def test_a_workbook_that_fails_verification_is_not_released(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import tally_templates.package as package

    def fail(path: Path, expected: list[object], **_: object) -> object:
        from tally_templates.writer import Check, VerificationReport

        return VerificationReport(path, [Check("voucher count", False, "forced")])

    monkeypatch.setattr(package, "verify_accounting_workbook", fail)
    items = [ExportItem("doc0", "file0.pdf", SELLER_GSTIN, _vouchers()[0])]
    with pytest.raises(PackageVerificationError):
        build_export_workbook(items, tmp_path / "Tally.xlsx")
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("printed", ["29-Karnataka", "Karnataka (29)", "29"])
def test_place_of_supply_is_the_state_name_tally_expects(printed: str) -> None:
    inv = make_invoice(igst="180.00")
    inv.document.place_of_supply = f(printed)
    inv.document.place_of_supply_code = Field.found("29", printed, Method.DERIVED, rule="pos_state")
    r = build_voucher(inv, classify(inv, SELLER), LedgerMapping())
    assert r.voucher.party.place_of_supply == "Karnataka"
    assert inv.document.place_of_supply.value == printed  # the reading itself is kept as printed
