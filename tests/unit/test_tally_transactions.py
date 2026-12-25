"""Learning how a company books its bills from a TallyPrime transactions export, and writing the masters Tally lacks.

Synthetic throughout: the vouchers are built here in Tally's JSON shape, never taken from a client's file."""

from __future__ import annotations

import codecs
import io
import json
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from invoice_engine.classify import CompanyProfile, classify
from invoice_engine.gstin import checksum_char
from invoice_engine.models import DocumentType, ExtractedInvoice, Field, LineItem, Method
from openpyxl import load_workbook
from tally_templates.masters import (
    Suggestion,
    TallyMastersError,
    items_by_key,
    learn_from,
    ledger_book,
    missing_masters,
    read_tally,
    suggest,
    suggest_later,
)
from tally_templates.masters_book import plan_masters, verify_masters_workbook, write_masters_workbook, year_start
from tally_templates.transactions import (
    BookedBill,
    Habit,
    Learned,
    amount_of,
    rename_bill,
    renames,
    replaced,
    summarize,
    with_earlier,
)
from tally_templates.vouchers import PURCHASE_LEDGER, BuildResult, LedgerMapping, build_voucher


def gstin(state: str, pan: str) -> str:
    first = f"{state}{pan}1Z"
    return first + checksum_char(first)


OURS = gstin("27", "AABCS1234F")
TRANSPORT = gstin("27", "AAPFS4521K")
GOODS = gstin("27", "AAMCN2233F")
CUSTOMER = gstin("07", "AAGCR5544N")


def group(name: str, parent: str | None = None) -> dict[str, Any]:
    m: dict[str, Any] = {"metadata": {"type": "Group", "name": name, "reservedname": "" if parent else name}}
    if parent:
        m |= {"parent": parent, "metadata": {"type": "Group", "name": name, "reservedname": name}}
    return m


def led(name: str, parent: str, **kw: Any) -> dict[str, Any]:
    return {"metadata": {"type": "Ledger", "name": name}, "parent": parent, **kw}


def vtype(name: str, parent: str) -> dict[str, Any]:
    return {"metadata": {"type": "Voucher Type", "name": name}, "parent": parent, "isactive": True}


def masters() -> list[dict[str, Any]]:
    return [
        *(group(g) for g in ("Sales Accounts", "Purchase Accounts", "Duties & Taxes", "Fixed Assets")),
        group("Sundry Debtors"),
        group("Sundry Creditors"),
        {"metadata": {"type": "TaxUnit", "name": "Maharashtra"}, "gstregnumber": OURS},
        led("Sales Local", "Sales Accounts"),
        led("Sales Interstate", "Sales Accounts"),
        led("Old Sales Interstate", "Sales Accounts"),
        led("Purchase A", "Purchase Accounts"),
        led("Purchase B", "Purchase Accounts"),
        led("CGST", "Duties & Taxes", taxtype="GST", gstdutyhead="CGST"),
        led("SGST", "Duties & Taxes", taxtype="GST", gstdutyhead="SGST/UTGST"),
        led("IGST", "Duties & Taxes", taxtype="GST", gstdutyhead="IGST"),
        led("Freight Inward", "Direct Expenses"),
        led("Professional Fees", "Indirect Expenses"),
        led("Office Computers", "Fixed Assets"),
        led("Swift Transport", "Sundry Creditors", partygstin=TRANSPORT),
        led("Goods Supplier", "Sundry Creditors", partygstin=GOODS),
        led("Adviser", "Sundry Creditors"),
        led("Delhi Customer", "Sundry Debtors", partygstin=CUSTOMER),
        {"metadata": {"type": "Godown", "name": "Main Location"}},
        {"metadata": {"type": "Godown", "name": "Shop"}},
        {"metadata": {"type": "Unit", "name": "Nos"}},
        {"metadata": {"type": "Stock Item", "name": "Steel Pipe 2in"}, "baseunits": "Nos"},
        *(vtype(n, n) for n in ("Sales", "Purchase", "Credit Note", "Debit Note", "Journal")),
        vtype("GST Purchase", "Purchase"),
    ]


_N = 0


def voucher(kind: str, party: str, lines: list[tuple[str, str]], **kw: Any) -> dict[str, Any]:
    """A voucher of ``party`` (balancing) and ``lines`` (ledger, signed amount: credit positive, as Tally has it)."""
    global _N
    _N += 1
    total = -sum((Decimal(a) for _, a in lines), Decimal(0))
    items = kw.pop("items", None)
    refs = kw.pop("refs", None)
    entry = {"ledgername": party, "amount": f"{total:.2f}"}
    if refs:
        entry["billallocations"] = [{"name": r, "billtype": "New Ref"} for r in refs]  # type: ignore[assignment]
    v: dict[str, Any] = {
        "metadata": {"type": "Voucher", "vchtype": kind},
        "guid": f"guid-{_N}",
        "vouchertypename": kind,
        "date": "20260510",
        "vouchernumber": str(_N),
        "partyledgername": party,
        "countryofresidence": "India",
        "ledgerentries": [entry, *({"ledgername": n, "amount": a} for n, a in lines)],
        **kw,
    }
    if items:
        name, ledger, amount, godown = items
        v["allinventoryentries"] = [
            {
                "stockitemname": name,
                "amount": amount,
                "accountingallocations": [{"ledgername": ledger, "amount": amount}],
                "batchallocations": [{"godownname": godown}],
            }
        ]
        v["ledgerentries"][0]["amount"] = f"{total - Decimal(amount):.2f}"
    return v


GST = [("CGST", "-90.00"), ("SGST", "-90.00")]


def freight(no: str, **kw: Any) -> dict[str, Any]:
    return voucher(
        "GST Purchase",
        "Swift Transport",
        [("Freight Inward", "-1000.00"), *GST],
        reference=no,
        referencedate="20260508",
        partygstin=TRANSPORT,
        **kw,
    )


def goods(no: str, **kw: Any) -> dict[str, Any]:
    return voucher(
        "GST Purchase",
        "Goods Supplier",
        GST,
        reference=no,
        partygstin=GOODS,
        items=("Steel Pipe 2in", "Purchase B", "-1000.00", "Shop"),
        **kw,
    )


def sale(no: str, **kw: Any) -> dict[str, Any]:
    return voucher(
        "Sales",
        "Delhi Customer",
        [("Sales Interstate", "1000.00"), ("IGST", "180.00")],
        partygstin=CUSTOMER,
        **{"vouchernumber": no, **kw},
    )


def export(msgs: list[dict[str, Any]]) -> bytes:
    return codecs.BOM_UTF16_LE + json.dumps({"tallymessage": msgs}, ensure_ascii=False).encode("utf-16-le")


def read(*files: list[dict[str, Any]]) -> tuple[Suggestion, Learned]:
    data = read_tally(*(io.BytesIO(export(f)) for f in files))
    learned = learn_from(data, ledger_book(data.masters))
    return suggest(data.masters, learned), learned


def test_masters_alone_ask_and_transactions_answer() -> None:
    alone = suggest(read_tally(export(masters())).masters)
    asked = {q.id for q in alone.questions}
    assert asked == {"ledger:sales_interstate", "ledger:purchase", "stock", "godown"}

    bills = [*(goods(f"G-{i}") for i in range(8)), *(sale(f"S-{i}") for i in range(2)), freight("F-1")]
    s, learned = read(masters(), bills)
    m = s.ledger_mapping
    assert m["sales_ledger_interstate"] == "Sales Interstate"  # not the old one nobody uses
    assert m["purchase_ledger"] == "Purchase B"
    assert m["voucher_type_names"]["purchase"] == "GST Purchase"
    assert m["use_inventory"] is True  # 8 of 10 sales and purchase bills have stock items
    assert m["godown"] == "Shop"
    assert m["purchase_ledger_by_party"] == {"Swift Transport": "Freight Inward"}
    assert learned.party_gstins[GOODS] == "Goods Supplier"
    assert s.questions == []
    LedgerMapping.model_validate(m)


def test_the_order_of_the_files_does_not_matter() -> None:
    bills = [goods("G-1"), freight("F-1")]
    a, b = read(masters(), bills), read(bills, masters())
    assert a[0].ledger_mapping == b[0].ledger_mapping
    assert a[1].model_dump() == b[1].model_dump()


def test_what_is_not_in_the_books_is_not_learned_from() -> None:
    bills = [
        freight("F-1"),
        freight("F-2", iscancelled=True),
        freight("F-3", isoptional=True),
        freight("F-4", isoptional="Yes"),
        voucher("Memorandum", "Swift Transport", [("Professional Fees", "-5000.00")]),
        voucher("Purchase Order", "Swift Transport", [("Professional Fees", "-5000.00")]),
        voucher("Payment", "Swift Transport", [("Professional Fees", "-5000.00")]),
    ]
    s, learned = read(masters(), bills)
    assert [b.number for b in learned.bills] == ["F-1"]
    assert learned.vouchers == len(bills)
    assert s.ledger_mapping["purchase_ledger_by_party"] == {"Swift Transport": "Freight Inward"}


def test_a_voucher_in_two_files_counts_once() -> None:
    v = freight("F-1")
    _, learned = read(masters(), [v], [v, freight("F-2")])
    assert [b.number for b in learned.bills] == ["F-1", "F-2"]


def test_a_supplier_booked_two_ways_is_not_guessed() -> None:
    other = voucher("GST Purchase", "Swift Transport", [("Professional Fees", "-1000.00"), *GST], reference="F-2")
    s, learned = read(masters(), [freight("F-1"), other])
    assert "purchase_ledger_by_party" not in s.ledger_mapping
    assert learned.suppliers_mixed == ["Swift Transport"]


def test_an_asset_bought_once_is_no_habit() -> None:
    pc = voucher("GST Purchase", "Swift Transport", [("Office Computers", "-50000.00"), *GST], reference="P-1")
    s, _ = read(masters(), [pc])
    assert "purchase_ledger_by_party" not in s.ledger_mapping


def test_bills_entered_by_journal_are_learned() -> None:
    j = voucher("Journal", "Adviser", [("Professional Fees", "-20000.00")], refs=["ADV/7"])
    s, learned = read(masters(), [j])
    assert s.ledger_mapping["purchase_ledger_by_party"] == {"Adviser": "Professional Fees"}
    assert [(b.party, b.number, b.amount) for b in learned.bills] == [("Adviser", "ADV/7", "20000.00")]


def test_bills_keep_the_suppliers_number_date_and_total() -> None:
    _, learned = read(masters(), [freight("KB/0042"), sale("INV-9")])
    by = {b.category: b for b in learned.bills}
    buy, sold = by["purchase"], by["sales"]
    assert (buy.number, buy.date, buy.booked_on, buy.amount) == ("KB/0042", "2026-05-08", "2026-05-10", "1180.00")
    assert (sold.number, sold.date, sold.amount, sold.gstin) == ("INV-9", "2026-05-10", "1180.00", CUSTOMER)


@pytest.mark.parametrize(
    ("text", "value"),
    [
        ("-1,180.00", "-1180.00"),
        ("-$4640.00 @ ₹ 83.50/$ = -₹ 387440.00", "-387440.00"),
        ("", None),
        ("abc", None),
        (None, None),
    ],
)
def test_amounts(text: str | None, value: str | None) -> None:
    assert amount_of(text) == (Decimal(value) if value else None)


def test_transactions_can_be_added_on_a_later_day() -> None:
    first = read_tally(export(masters()))
    book = ledger_book(first.masters)
    later = read_tally(export([goods("G-1"), goods("G-2"), freight("F-1")]))
    assert not later.has_masters
    s = suggest_later(book, learn_from(later, book), first.masters.godowns, tds_set=False)
    m = s.ledger_mapping
    assert m["purchase_ledger"] == "Purchase B" and m["godown"] == "Shop"
    assert m["purchase_ledger_by_party"] == {"Swift Transport": "Freight Inward"}
    # nothing the vouchers do not show is touched: there was no sale
    assert not [k for k in m if k.startswith(("sales_ledger", "output_", "input_"))]
    assert all(q.default is not None for q in s.questions)


def test_untrusted_vouchers_do_not_stop_the_reading() -> None:
    odd: list[Any] = [
        {"metadata": {"type": "Voucher"}},
        {"metadata": {"type": "Voucher"}, "vouchertypename": "Sales", "date": "not a date"},
        {"metadata": {"type": "Voucher"}, "vouchertypename": "Sales", "date": "20260510", "ledgerentries": "x"},
        {"metadata": {"type": "Voucher"}, "vouchertypename": ["Sales"], "date": 5, "ledgerentries": [None, 3]},
        freight("F-1"),
    ]
    _, learned = read(masters(), odd)
    assert len(learned.bills) == 1 and learned.vouchers == len(odd)


def test_a_cut_off_file_is_refused() -> None:
    raw = export([*masters(), freight("F-1")])
    with pytest.raises(TallyMastersError):
        read_tally(raw[: len(raw) // 2 * 2 - 400])


# ------------------------------------------------------------------------------------------ booking one bill
def F(v: object) -> Field:  # type: ignore[type-arg]
    return Field.found(v, str(v), Method.USER)


def bill(supplier: str, supplier_gstin: str | None, *descriptions: tuple[str, str | None]) -> ExtractedInvoice:
    inv = ExtractedInvoice()
    inv.document.document_type = F(DocumentType.TAX_INVOICE)
    inv.document.invoice_number = F("B-1")
    inv.document.invoice_date = F(date(2026, 6, 3))
    inv.supplier.legal_name = F(supplier)
    if supplier_gstin:
        inv.supplier.gstin = F(supplier_gstin)
        inv.supplier.state = F("Maharashtra")
    inv.buyer.legal_name = F("Our Firm")
    inv.buyer.gstin = F(OURS)
    for i, (desc, unit) in enumerate(descriptions or (("Service", None),), start=1):
        item = LineItem(index=i, description=F(desc), hsn_sac=F("7306"), taxable_value=F(Decimal("1000.00")))
        item.gst_rate = F(Decimal(18))
        if unit:
            item.quantity, item.uom, item.rate = F(Decimal(10)), F(unit), F(Decimal("100.00"))
        inv.items.append(item)
    n = max(len(descriptions), 1)
    t = inv.totals
    t.taxable_amount = F(Decimal(1000 * n))
    t.cgst, t.sgst = F(Decimal(90 * n)), F(Decimal(90 * n))
    t.grand_total = F(Decimal(1180 * n))
    return inv


def book(inv: ExtractedInvoice, m: dict[str, Any], **kw: Any) -> BuildResult:
    cls = classify(inv, CompanyProfile(name="Our Firm", gstins=[OURS]))
    assert cls.category is not None and cls.category.value == "purchase"
    return build_voucher(inv, cls, LedgerMapping.model_validate(m), company_state_code="27", **kw)


def test_a_bill_goes_where_its_suppliers_bills_go() -> None:
    s, _ = read(masters(), [freight("F-1"), goods("G-1")])
    inv = bill("SWIFT TRANSPORT PVT LTD", TRANSPORT)
    r = book(inv, s.ledger_mapping)
    assert r.voucher is not None and r.ledger_from == "supplier"
    assert [e.ledger for e in r.voucher.entries][:2] == ["Swift Transport", "Freight Inward"]
    assert r.voucher.voucher_type_name == "GST Purchase"
    # a reviewer's choice for this one bill comes first; "*" is the purchase ledger
    one = book(inv, s.ledger_mapping, book_ledger="Professional Fees")
    assert one.voucher is not None and one.ledger_from == "bill"
    assert "Professional Fees" in [e.ledger for e in one.voucher.entries]
    stock = book(inv, s.ledger_mapping, book_ledger=PURCHASE_LEDGER)
    assert stock.voucher is not None and "Purchase B" in [e.ledger for e in stock.voucher.entries]


def test_items_are_written_as_tally_spells_them() -> None:
    s, _ = read(masters(), [goods(f"G-{i}") for i in range(3)])
    r = book(
        bill("Goods Supplier", GOODS, ("STEEL PIPE  2IN", "NOS")),
        s.ledger_mapping,
        tally_items=items_by_key({"Steel Pipe 2in": "Nos"}),
    )
    assert r.voucher is not None
    (item,) = [a for e in r.voucher.entries for a in e.items]
    assert (item.stock_item, item.unit, item.godown) == ("Steel Pipe 2in", "Nos", "Shop")


def test_an_item_in_another_unit_is_pointed_out() -> None:
    s, _ = read(masters(), [goods(f"G-{i}") for i in range(3)])
    r = book(
        bill("Goods Supplier", GOODS, ("Steel Pipe 2in", "KGS")),
        s.ledger_mapping,
        tally_items=items_by_key({"Steel Pipe 2in": "Nos"}),
    )
    assert any(i.code == "unit_differs" for i in r.issues)


# ------------------------------------------------------------------------------------------ the masters Tally lacks
def test_the_masters_workbook_holds_what_the_bills_show(tmp_path: Path) -> None:
    s, _ = read(masters(), [goods(f"G-{i}") for i in range(3)])
    inv = bill("New Supplier LLP", gstin("27", "AAQFN7788K"), ("Copper Wire", "KGS"), ("Copper Rod", "KGS"))
    inv.supplier.address_lines = ["12 Market Road", "Andheri East"]
    r = book(inv, s.ledger_mapping)
    assert r.voucher is not None
    missing = {
        "Ledger": ["New Supplier LLP", "Mystery Ledger"],
        "Stock item": ["Copper Wire", "Copper Rod"],
        "Unit": ["Kgs"],
        "Voucher type": ["Bill of Supply"],
    }
    plan = plan_masters([r.voucher], missing)
    made = {(m.kind, m.name): m for m in plan.create}
    assert set(made) == {
        ("Ledger", "New Supplier LLP"),
        ("Stock item", "Copper Wire"),
        ("Stock item", "Copper Rod"),
        ("Unit", "Kgs"),
    }
    # what the bills say nothing about is never invented
    assert plan.by_hand == {"Ledger": ["Mystery Ledger"], "Voucher type": ["Bill of Supply"]}
    party = made[("Ledger", "New Supplier LLP")]
    assert party.fields["Group Name"] == "Sundry Creditors"
    wire = made[("Stock item", "Copper Wire")].fields
    assert wire["HSN/SAC"] == "7306" and wire["IGST Rate"] == Decimal(18)
    assert wire["GST Rate - Applicable From"] == date(2026, 4, 1)

    out = tmp_path / "masters.xlsx"
    report = write_masters_workbook(plan.create, out)
    assert report.passed, report
    assert verify_masters_workbook(out, plan.create).passed
    wb = load_workbook(out)
    cells = {str(c.value) for ws in wb for row in ws.iter_rows() for c in row if c.value is not None}
    assert {"New Supplier LLP", "Copper Wire", "Kgs", "12 Market Road"} <= cells
    assert not any(c.data_type == "f" for ws in wb for row in ws.iter_rows() for c in row)


def test_a_zero_rate_is_left_to_a_person() -> None:
    s, _ = read(masters(), [goods(f"G-{i}") for i in range(3)])
    inv = bill("Goods Supplier", GOODS, ("Rice", "KGS"))
    inv.items[0].gst_rate = F(Decimal(0))
    inv.totals.cgst, inv.totals.sgst, inv.totals.grand_total = F(Decimal(0)), F(Decimal(0)), F(Decimal(1000))
    r = book(inv, s.ledger_mapping)
    assert r.voucher is not None
    (rice,) = plan_masters([r.voucher], {"Stock item": ["Rice"]}).create
    assert "IGST Rate" not in rice.fields and "GST - Taxability Type" not in rice.fields


def test_nothing_missing_needs_no_workbook() -> None:
    assert plan_masters([], missing_masters({"Ledger": ["CGST"]}, {"Ledger": ["cgst"]})).create == []


@pytest.mark.parametrize(
    ("day", "start"), [(date(2026, 3, 31), date(2025, 4, 1)), (date(2026, 4, 1), date(2026, 4, 1))]
)
def test_the_financial_year_starts_in_april(day: date, start: date) -> None:
    assert year_start(day) == start


# ------------------------------------------------------------------------------------------ remembering
def plain(no: str, **kw: Any) -> dict[str, Any]:
    """A goods bill entered as amounts only, without stock items."""
    return voucher("GST Purchase", "Goods Supplier", [("Purchase B", "-1000.00"), *GST], reference=no, **kw)


def read_with(earlier: list[BookedBill], *files: list[dict[str, Any]]) -> tuple[Suggestion, Learned]:
    data = read_tally(*(io.BytesIO(export(f)) for f in files))
    learned = learn_from(data, ledger_book(data.masters), earlier=earlier)
    return suggest(data.masters, learned), learned


def test_a_later_file_adds_to_what_was_read_before() -> None:
    _, year = read(masters(), [goods(f"G-{m}", date=f"2026{m:02d}10") for m in range(4, 13)])
    later = [plain("P-1", date="20270105"), plain("P-2", date="20270106")]
    alone, _ = read(masters(), later)
    assert alone.ledger_mapping["use_inventory"] is False  # two bills on their own would undo the year
    s, learned = read_with(year.bills, masters(), later)
    assert s.ledger_mapping["use_inventory"] is True  # 9 of the 11 bills read so far have stock items
    assert s.ledger_mapping["godown"] == "Shop"
    assert learned.earlier == 9 and [b.number for b in learned.bills] == ["P-1", "P-2"]  # only the new are stored
    assert s.counts["bills_before"] == 9


def test_a_period_read_again_is_counted_as_tally_has_it_now() -> None:
    _, first = read(masters(), [goods(f"G-{i}") for i in range(5)])
    # the same days read again: the bills were changed in Tally to amounts only
    s, learned = read_with(first.bills, masters(), [plain(f"P-{i}") for i in range(5)])
    assert learned.earlier == 0 and s.ledger_mapping["use_inventory"] is False


def test_bills_over_a_year_old_stop_counting() -> None:
    _, old = read(masters(), [goods(f"G-{i}", date="20250410") for i in range(9)])
    s, learned = read_with(old.bills, masters(), [plain("P-1", date="20260510"), plain("P-2", date="20260511")])
    assert learned.earlier == 0 and s.ledger_mapping["use_inventory"] is False


def test_what_was_read_before_counts_when_the_masters_are_read_again() -> None:
    _, year = read(masters(), [goods(f"G-{i}") for i in range(4)])
    data = read_tally(export(masters()))
    recalled = with_earlier(Learned(), year.bills)
    assert recalled.earlier == 4
    s = suggest(data.masters, recalled)
    assert s.ledger_mapping["use_inventory"] is True and s.ledger_mapping["godown"] == "Shop"
    assert "stock" not in {q.id for q in s.questions}


def test_how_a_bill_was_booked_survives_being_stored() -> None:
    bills = [
        goods("G-1"),
        freight("F-1", refs=["F-1"]),
        sale("S-1"),
        voucher("Journal", "Adviser", [("Professional Fees", "-20000.00")], refs=["ADV/7"]),
    ]
    _, learned = read(masters(), bills)
    stored = [
        BookedBill.model_validate(json.loads(json.dumps(b.model_dump(mode="json", exclude_defaults=True))))
        for b in learned.bills
    ]
    again = summarize(stored)
    file_only = {"bills", "vouchers", "skipped", "by_type", "date_from", "date_to"}
    assert again.model_dump(exclude=file_only) == learned.model_dump(exclude=file_only)
    assert all(b.habit is not None for b in stored)
    # a bill kept by an older version, without a habit, is not counted
    assert summarize([BookedBill(**{**b.model_dump(), "habit": None}) for b in learned.bills]).learned_from == 0


def test_bill_by_bill_is_learned_from_the_bills() -> None:
    s, learned = read(masters(), [freight(f"F-{i}", refs=[f"F-{i}"]) for i in range(4)])
    assert (learned.bill_wise, learned.not_bill_wise) == (4, 0) and s.ledger_mapping["bill_by_bill"] is True
    s, learned = read(masters(), [freight(f"F-{i}") for i in range(4)])
    assert (learned.bill_wise, learned.not_bill_wise) == (0, 4) and s.ledger_mapping["bill_by_bill"] is False
    # half and half: the vouchers do not settle it, and the setting is left as it is
    s, _ = read(masters(), [freight("F-1", refs=["F-1"]), freight("F-2")])
    assert "bill_by_bill" not in s.ledger_mapping


def test_bill_by_bill_from_transactions_read_on_a_later_day() -> None:
    first = read_tally(export(masters()))
    book = ledger_book(first.masters)
    later = read_tally(export([freight(f"F-{i}") for i in range(3)]))
    s = suggest_later(book, learn_from(later, book), first.masters.godowns, tds_set=False)
    assert s.ledger_mapping["bill_by_bill"] is False


# ------------------------------------------------------------------------------------------ ways that change
def weekly(i: int) -> str:
    """The i-th Friday from 1 May 2026."""
    return (date(2026, 5, 1) + timedelta(days=7 * i)).strftime("%Y%m%d")


def test_a_new_way_for_the_whole_company_is_told_and_changes_nothing() -> None:
    old = [goods(f"G-{i}", date=f"202604{i + 10}") for i in range(20)]
    new = [plain(f"P-{i}", date=weekly(i), partygstin=GOODS) for i in range(6)]
    s, learned = read(masters(), new, old)  # the order of the files does not matter, only the days
    assert s.ledger_mapping["use_inventory"] is not False
    change = next(c for c in learned.changes if c.key == "use_inventory")
    assert (change.was, change.now, change.since, change.bills) == (True, False, "2026-05-01", 6)
    assert change.followed is False and (learned.with_items, learned.without_items) == (20, 6)


def test_a_batch_or_a_busy_week_is_not_a_new_way() -> None:
    old = [goods(f"G-{i}", date=f"202604{i + 10}") for i in range(20)]
    one_day = [plain(f"P-{i}", date="20260531") for i in range(30)]
    one_week = [plain(f"P-{i}", date=f"202605{i + 10}") for i in range(7)]
    for batch in (one_day, one_week):
        for files in ((old, batch), (batch, old)):
            _, learned = read(masters(), *files)
            assert learned.changes == [] and learned.with_items == 20
    # a bill the old way on the last day counts against a change, wherever the file has it
    weeks = [plain(f"P-{i}", date=weekly(i)) for i in range(6)]
    last = goods("G-last", date=weekly(5))
    for files in ([*old, *weeks, last], [*old, last, *weeks]):
        assert read(masters(), files)[1].changes == []


def test_a_few_odd_bills_are_not_a_new_way() -> None:
    old = [goods(f"G-{i}", date=f"202604{i + 10}") for i in range(20)]
    few = [plain(f"P-{i}", date=weekly(i)) for i in range(4)]
    s, learned = read(masters(), old, few)
    assert s.ledger_mapping["use_inventory"] is True and learned.changes == []
    # both ways all along, ending in a run of one: not a change either, and left to the person
    mixed = [(goods if i % 2 else plain)(f"M-{i}", date=f"202604{i + 10}") for i in range(12)]
    s, learned = read(masters(), mixed, [plain(f"P-{i}", date=weekly(i)) for i in range(6)])
    assert learned.changes == [] and "stock" in {q.id for q in s.questions}


def fees(n: int, day: Any = weekly) -> list[dict[str, Any]]:
    lines = [("Professional Fees", "-1000.00"), *GST]
    return [voucher("GST Purchase", "Swift Transport", lines, date=day(i)) for i in range(n)]


def test_a_suppliers_new_ledger_is_noticed() -> None:
    old = [freight(f"F-{i}", date=f"202604{i + 10}") for i in range(8)]
    s, learned = read(masters(), old, fees(5, lambda i: f"202606{i + 10}"))
    # five days running: told, not followed yet
    assert [(c.name, c.now, c.bills, c.followed, c.early) for c in learned.changes] == [
        ("Swift Transport", "Professional Fees", 5, False, True)
    ]
    assert "purchase_ledger_by_party" not in s.ledger_mapping
    assert read(masters(), old, fees(2))[1].changes == []  # two bills say nothing
    s, learned = read(masters(), old, fees(6))
    assert s.ledger_mapping["purchase_ledger_by_party"] == {"Swift Transport": "Professional Fees"}
    assert [(c.name, c.was, c.now, c.followed) for c in learned.changes if c.key == "purchase_ledger_by_party"] == [
        ("Swift Transport", "Freight Inward", "Professional Fees", True)
    ]


def test_bills_under_the_tds_limit_do_not_switch_tds_off() -> None:
    def bill(i: int, on: bool) -> BookedBill:
        day = f"{weekly(i)[:4]}-{weekly(i)[4:6]}-{weekly(i)[6:]}"
        habit = Habit(type="Purchase", party_ledger=True, expense="Professional Fees", tds_on_bill=on)
        return BookedBill(category="purchase", party="Adviser", date=day, booked_on=day, amount="1.00", habit=habit)

    learned = summarize([*(bill(i, True) for i in range(20)), *(bill(i, False) for i in range(20, 30))])
    assert (learned.tds_on_bill, learned.tds_not_on_bill) == (20, 10)
    assert not any(c.key == "deduct_tds" for c in learned.changes)


# ------------------------------------------------------------------------------------------ names that change
def with_ids(msgs: list[dict[str, Any]], **new_names: str) -> list[dict[str, Any]]:
    """The masters with Tally's ids, some renamed since: an id stays with its master."""
    out = []
    for i, m in enumerate(msgs):
        meta = m["metadata"]
        name = new_names.get(meta["name"].replace(" ", "_"), meta["name"])
        out.append({**m, "guid": f"company-{i:08x}", "metadata": {**meta, "name": name}})
    return out


def test_a_master_renamed_in_tally_is_the_same_master() -> None:
    _, year = read(with_ids(masters()), [freight(f"F-{i}") for i in range(3)] + [goods("G-1")])
    now = with_ids(
        masters(),
        Swift_Transport="Swift Movers",
        Freight_Inward="Carriage",
        Shop="Showroom",
        GST_Purchase="Purchase GST",
    )
    before = read_tally(export(with_ids(masters()))).masters.ids
    data = read_tally(export(now))
    changed = renames(before, data.masters.ids)
    assert changed == {
        "Ledger": {"Swift Transport": "Swift Movers", "Freight Inward": "Carriage"},
        "Godown": {"Shop": "Showroom"},
        "Voucher type": {"GST Purchase": "Purchase GST"},
    }
    book = ledger_book(data.masters)
    learned = with_earlier(Learned(), [rename_bill(b, changed) for b in year.bills], book=book)
    s = suggest(data.masters, learned)
    assert s.ledger_mapping["purchase_ledger_by_party"] == {"Swift Movers": "Carriage"}
    assert s.ledger_mapping["godown"] == "Showroom"
    assert s.ledger_mapping["voucher_type_names"]["purchase"] == "Purchase GST"
    assert renames(before, before) == {} and renames({}, before) == {}


def test_a_name_that_is_gone_from_tally_is_not_a_habit() -> None:
    _, year = read(masters(), [freight(f"F-{i}") for i in range(3)])
    left = [m for m in masters() if m["metadata"]["name"] not in ("Freight Inward", "GST Purchase")]
    s, learned = read_with(year.bills, left, [goods("G-1", vouchertypename="Purchase", date="20260601")])
    assert "purchase_ledger_by_party" not in s.ledger_mapping and learned.by_supplier.get("Swift Transport") is None
    assert s.ledger_mapping["voucher_type_names"]["purchase"] == "Purchase"


def test_an_id_on_two_masters_says_nothing() -> None:
    twice = [{**led(n, "Sundry Creditors"), "guid": "same"} for n in ("One", "Two")]
    assert read_tally(export([*masters(), *twice])).masters.ids["Ledger"] == {}


def test_the_items_a_supplier_sells_are_remembered() -> None:
    _, learned = read(masters(), [goods("G-1")])
    habit = learned.bills[0].habit
    assert habit is not None and habit.stock == ["Steel Pipe 2in"]


def test_a_year_end_ledger_is_not_followed_when_a_new_one_took_its_name() -> None:
    before = {"Ledger": {"g1": "Purchase", "g2": "Rent", "g3": "A", "g4": "B"}}
    now = {"Ledger": {"g1": "Purchase 2025-26", "g2": "Office Rent", "g3": "B", "g4": "A", "g9": "Purchase"}}
    assert renames(before, now) == {"Ledger": {"Rent": "Office Rent", "A": "B", "B": "A"}}
    assert replaced(before, now) == {"Ledger": {"Purchase 2025-26": "Purchase"}}
