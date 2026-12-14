"""How a workbook must be laid out for TallyPrime to read each voucher whole (synthetic data).

TallyPrime groups the rows of an import into vouchers by Voucher Date, Voucher Type Name and Voucher Number, so
they are on every row and each voucher's are its own. Stock lines carry a godown when the company names one, a
discounted line is written at its net rate, and TDS carries its nature of payment and bill allocation."""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from typing import Any

from invoice_engine.classify import classify
from openpyxl import load_workbook
from tally_templates.package import masters_required
from tally_templates.vouchers import Voucher, build_voucher
from tally_templates.writer import verify_accounting_workbook, voucher_numbers, write_accounting_workbook
from test_tally_services import US, bill, f, mapping

D = Decimal


def rows(path: Path) -> list[dict[str, Any]]:
    ws = load_workbook(path)["Accounting Voucher"]
    headers = [c.value for c in ws[1]]
    return [dict(zip(headers, r, strict=True)) for r in ws.iter_rows(min_row=2, values_only=True)]


def voucher(lines: list[tuple[str, str, str, str]], number: str = "B/26-27/0042", **kw: Any) -> Voucher:
    inv = bill(lines, **kw)
    inv.document.invoice_number = f(number)
    r = build_voucher(inv, classify(inv, US), mapping(godown="Main Location"))
    assert r.voucher is not None, r.issues
    return r.voucher


def test_date_type_and_number_are_on_every_row(tmp_path: Path) -> None:
    goods = voucher([("Laptop 15.6 inch", "8471", "48000", "18"), ("Wireless Mouse", "8471", "900", "18")])
    rent = voucher([("Statutory audit", "998221", "75000", "18")], number="DA/118")
    out = tmp_path / "v.xlsx"
    write_accounting_workbook([goods, rent], out)
    assert verify_accounting_workbook(out, [goods, rent]).passed
    written = rows(out)
    assert all(r["Voucher Date"] and r["Voucher Type Name"] == "Purchase" and r["Voucher Number"] for r in written)
    # two purchases on the same day stay apart: each keeps the supplier's number
    assert {r["Voucher Number"] for r in written} == {"B/26-27/0042", "DA/118"}
    assert len(written) == len(goods.entries) + 1 + len(rent.entries)  # second item on its own row


def test_every_voucher_gets_a_number_of_its_own() -> None:
    a = voucher([("Statutory audit", "998221", "75000", "18")], number="101")
    b = voucher([("Tax audit", "998221", "60000", "18")], number="101", supplier="Mehta & Co")
    c = voucher([("Retainer", "998221", "55000", "18")], number="")
    c.number = None
    numbers, warnings = voucher_numbers([a, b, c])
    assert numbers == ["101", "101-2", "P/201126/1"]
    assert len(warnings) == 1 and "'101'" in warnings[0]


def test_the_verifier_refuses_rows_tally_would_merge(tmp_path: Path) -> None:
    v = voucher([("Laptop 15.6 inch", "8471", "48000", "18")])
    out = tmp_path / "v.xlsx"
    write_accounting_workbook([v], out)
    wb = load_workbook(out)
    ws = wb["Accounting Voucher"]
    ws.cell(row=3, column=3).value = None  # a continuation row without its voucher number
    wb.save(out)
    failed = {c.name for c in verify_accounting_workbook(out, [v]).failures()}
    assert "voucher date, type and number on every row" in failed


def test_stock_lines_carry_the_godown(tmp_path: Path) -> None:
    v = voucher([("Laptop 15.6 inch", "8471", "48000", "18"), ("Wireless Mouse", "8471", "900", "18")])
    out = tmp_path / "v.xlsx"
    write_accounting_workbook([v], out)
    items = [r for r in rows(out) if r["Item Name"]]
    assert [r["Item Allocations - Godown Name"] for r in items] == ["Main Location", "Main Location"]
    assert masters_required([v])["Godown"] == ["Main Location"]
    # the same layout for every company: Tally's primary godown by default, a renamed one where set
    inv = bill([("Laptop 15.6 inch", "8471", "48000", "18")])
    for m, want in (
        (mapping(), "Main Location"),
        (mapping(godown=""), "Main Location"),
        (mapping(godown="Shop"), "Shop"),
    ):
        plain = build_voucher(inv, classify(inv, US), m).voucher
        assert plain is not None and masters_required([plain])["Godown"] == [want]
    # an accounting-only voucher has no stock line and needs no godown
    fees = build_voucher(bill([("Audit", "998221", "75000", "18")]), classify(inv, US), mapping()).voucher
    assert fees is not None and "Godown" not in masters_required([fees])


def test_a_discounted_line_is_written_at_its_net_rate() -> None:
    inv = bill([("Smart Watch - Fitness Series", "8517", "25650", "18")])
    it = inv.items[0]
    it.quantity, it.rate, it.discount = f(D(10)), f(D(2850)), f(D(10))  # 10 x 2,850 less 10% = 25,650
    v = build_voucher(inv, classify(inv, US), mapping()).voucher
    assert v is not None
    a = next(a for e in v.entries for a in e.items)
    assert (a.quantity, a.rate, a.amount) == (D(10), D("2565.00"), D("25650.00"))


def test_tds_carries_its_nature_and_bill_allocation(tmp_path: Path) -> None:
    v = voucher([("Statutory audit", "998221", "75000", "18")], number="DA/26-27/118")
    out = tmp_path / "v.xlsx"
    write_accounting_workbook([v], out)
    assert verify_accounting_workbook(out, [v]).passed
    by_ledger = {r["Ledger Name"]: r for r in rows(out) if r["Ledger Name"]}
    fees = by_ledger["Professional & Legal Fees"]
    assert fees["TDS - Nature of Payments"] == "Fees for Professional Services"
    assert D(str(fees["TDS - Assessable Value"])) == D(75000)
    duty = by_ledger["TDS Payable - Professional Fees"]
    assert duty["TDS Bill Allocations - Type of Ref"] == "New Ref"
    assert duty["TDS Bill Allocations - Name"] == "DA/26-27/118"
    assert duty["TDS Bill Allocations - Party Ledger"] == "Desai & Co"
    assert duty["TDS Bill Allocations - Expenses Ledger"] == "Professional & Legal Fees"
    assert duty["TDS Bill Allocations - Duty Ledger"] == "TDS Payable - Professional Fees"
    assert D(str(duty["TDS Bill Allocations - Assessable Amount"])) == D(75000)
    assert D(str(duty["TDS Bill Allocations - Payable Amount"])) == D(7500)


def test_tds_on_two_expense_ledgers_is_split_to_the_rupee() -> None:
    m = mapping(
        purchase_ledger_by_sac={"998221": "Professional & Legal Fees", "998222": "Legal Fees"},
        tds_nature_by_ledger={
            "Professional & Legal Fees": "Fees for Professional Services",
            "Legal Fees": "Fees for Professional Services",
        },
    )
    inv = bill([("Statutory audit", "998221", "60005", "18"), ("Legal opinion", "998222", "20005", "18")])
    v = build_voucher(inv, classify(inv, US), m).voucher
    assert v is not None
    duty = next(e for e in v.entries if e.role == "tds")
    assert duty.amount == D("8001.00")  # 10% of 80,010, to the rupee
    assert [(b.expense_ledger, b.payable) for b in duty.tds_bills] == [
        ("Professional & Legal Fees", D("6001.00")),  # 6,000.50 rounded up
        ("Legal Fees", D("2000.00")),  # the rest, so the parts add up
    ]
    assert sum(b.payable for b in duty.tds_bills) == duty.amount


def test_a_batch_wise_item_is_exported_with_a_warning() -> None:
    inv = bill([("Laptop 15.6 inch", "8471", "48000", "18")])
    r = build_voucher(inv, classify(inv, US), mapping(batch_items=["LAPTOP 15.6 INCH"]))
    assert r.ok and r.voucher is not None
    assert [(i.code, i.severity) for i in r.issues] == [("batch_item", "warning")]
