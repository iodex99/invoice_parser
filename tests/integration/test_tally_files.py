"""A company set up from its Tally masters and transactions, and what that does to its bills: the ledgers they go to, bills
already in Tally, the choices a reviewer makes, and the masters file that goes with an export.

The invoices and the Tally files are synthetic; the Tally files are built here around the invoice being read."""

from __future__ import annotations

import codecs
import hashlib
import io
import json
from collections.abc import Iterator
from decimal import Decimal
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook

pytest.importorskip("local_api")

from invoice_engine.gstin import checksum_char
from local_api.app import create_app
from local_api.booking import _similar_parties
from local_api.company_memory import as_applied, combined
from local_api.config import Settings
from local_api.db import Company, TallyBill
from local_api.processing import run_worker_once
from local_api.tally_files import in_tally_issue
from tally_templates.masters import Suggestion
from tally_templates.vouchers import LedgerMapping

ADMIN_PW = "Correct-Horse-42"


@pytest.fixture
def api(tmp_path: Path, license_kit: Any) -> Iterator[Api]:
    from license_agent.licence import LicenseStore

    s = Settings(
        data_dir=tmp_path / "data",
        run_worker=False,
        allowed_hosts=["testserver", "127.0.0.1"],
        license_keyring_path=str(license_kit.keyring_path),
        license_allow_test_keys=True,
    )
    store = LicenseStore(s.data_dir)
    store.save_token(license_kit.issue(store.installation_id(), seats=3))
    app = create_app(s)
    with TestClient(app) as c:
        yield Api(c, app.state.ip)


class Api:
    def __init__(self, c: TestClient, state: Any) -> None:
        self.c, self.state = c, state
        r = c.post("/api/setup", json={"username": "admin", "display_name": "Admin", "password": ADMIN_PW})
        self.h = {"Authorization": f"Bearer {r.json()['token']}"}

    def get(self, url: str, **params: Any) -> Any:
        r = self.c.get(f"/api{url}", headers=self.h, params=params)
        assert r.status_code == 200, r.text
        return r.json()

    def send(self, method: str, url: str, body: dict[str, Any], expect: int = 200) -> Any:
        r = self.c.request(method, f"/api{url}", headers=self.h, json=body)
        assert r.status_code == expect, r.text
        return r.json()

    def read(self, *files: bytes, expect: int = 201, **form: str) -> Any:
        r = self.c.post(
            "/api/tally-masters",
            headers=self.h,
            files=[("files", (f"f{i}.json", f, "application/json")) for i, f in enumerate(files)],
            data=form,
        )
        assert r.status_code == expect, r.text
        return r.json() if expect == 201 else r.json()["detail"]

    def upload(self, company_id: str, pdf: Path) -> dict[str, Any]:
        b = self.send("POST", f"/companies/{company_id}/batches", {"name": pdf.stem}, 201)
        files = [("files", (pdf.name, pdf.read_bytes(), "application/pdf"))]
        assert self.c.post(f"/api/batches/{b['id']}/files", headers=self.h, files=files).status_code == 201
        with self.state.sessionmaker() as db:
            while run_worker_once(db, self.state.settings, None, self.state.box):
                pass
        doc = self.get("/documents", batch_id=b["id"])["items"][0]
        return dict(self.get(f"/documents/{doc['id']}"))


def tally(msgs: list[dict[str, Any]]) -> bytes:
    return codecs.BOM_UTF16_LE + json.dumps({"tallymessage": msgs}).encode("utf-16-le")


def led(name: str, parent: str, **kw: Any) -> dict[str, Any]:
    return {"metadata": {"type": "Ledger", "name": name}, "parent": parent, **kw}


def masters(ours: str, *parties: dict[str, Any]) -> bytes:
    groups = ("Sales Accounts", "Purchase Accounts", "Duties & Taxes", "Sundry Creditors", "Sundry Debtors")
    return tally(
        [
            *({"metadata": {"type": "Group", "name": g, "reservedname": g}} for g in groups),
            {"metadata": {"type": "TaxUnit", "name": "Registration"}, "gstregnumber": ours},
            led("Sales", "Sales Accounts"),
            led("Purchase", "Purchase Accounts"),
            *(
                led(n, "Duties & Taxes", taxtype="GST", gstdutyhead=h)
                for n, h in (("CGST", "CGST"), ("SGST", "SGST/UTGST"), ("IGST", "IGST"))
            ),
            led("Office Supplies", "Indirect Expenses"),
            led("Repairs", "Indirect Expenses"),
            led("Round Off", "Indirect Expenses"),
            *parties,
            {"metadata": {"type": "Voucher Type", "name": "Purchase"}, "parent": "Purchase", "isactive": True},
        ]
    )


def booked(party: str, gstin: str | None, ledger: str, number: str, day: str, amount: str, guid: str) -> dict[str, Any]:
    return {
        "metadata": {"type": "Voucher", "vchtype": "Purchase"},
        "guid": guid,
        "vouchertypename": "Purchase",
        "date": day,
        "vouchernumber": guid,
        "reference": number,
        "referencedate": day,
        "partyledgername": party,
        "partygstin": gstin or "",
        "countryofresidence": "India",
        "ledgerentries": [{"ledgername": party, "amount": amount}, {"ledgername": ledger, "amount": f"-{amount}"}],
    }


@pytest.fixture
def bill(synth: ModuleType, tmp_path: Path) -> tuple[Any, Path]:
    """A supplier's bill to one of our companies: a synthetic invoice, read from the buyer's side."""
    seller = synth.SELLERS[0]
    spec = next(
        s
        for s in synth.build_corpus(30, 4242)
        if s.seller is seller and s.title == "TAX INVOICE" and not s.extra_pages_of_items and s.buyer.gstin
    )
    pdf = tmp_path / "bill.pdf"
    synth.render(spec, pdf)
    return spec, pdf


def test_a_company_from_masters_and_transactions(api: Api, bill: tuple[Any, Path]) -> None:
    spec, pdf = bill
    ours, theirs = spec.buyer.gstin, spec.seller.gstin
    supplier = led("Our Supplier", "Sundry Creditors", partygstin=theirs)
    book = masters(ours, supplier)
    old = [
        booked("Our Supplier", theirs, "Office Supplies", f"OLD-{i}", "20260405", "118.00", f"g{i}") for i in range(3)
    ]

    # transactions alone do not say what the ledgers are for
    assert api.read(tally(old), expect=422)["code"] == "masters_first"

    # both together, in either order; nothing is asked that the files answer
    sug = api.read(tally(old), book)
    assert sug["counts"]["vouchers"] == 3 and sug["transactions"]["bills"] == 3
    assert sug["transactions"]["date_from"] == "2026-04-05"
    assert sug["ledger_mapping"]["purchase_ledger_by_party"] == {"Our Supplier": "Office Supplies"}
    assert sug["questions"] == []
    c = api.send(
        "POST",
        "/companies",
        {
            "name": spec.buyer.name,
            "gstins": sug["gstins"],
            "ledger_mapping": sug["ledger_mapping"],
            "tally_import_id": sug["import_id"],
        },
        201,
    )
    assert c["tally_masters"]["transactions"]["bills"] == 3 and c["tally_masters"]["can_add_transactions"]
    assert "bills" not in c["tally_masters"]

    # the supplier's bill goes where its bills go, and the reviewer sees it as the file will hold it
    d = api.upload(c["id"], pdf)
    assert d["category"] == "purchase", d["status_reason"]
    view = api.get(f"/documents/{d['id']}/booking")
    assert view["checked"] and view["party"]["known"] is True and view["party"]["ledger"] == "Our Supplier"
    assert view["ledger_from"] == "supplier" and view["supplier_ledger"] == "Office Supplies"
    ledgers = [e["ledger"] for e in view["entries"]]
    assert ledgers[0] == "Our Supplier" and "Office Supplies" in ledgers
    assert all(e["known"] for e in view["entries"])
    assert view["in_tally"] is None and not any(i["code"] == "already_in_tally" for i in d["extraction"]["issues"])

    # the bill is then entered in Tally by hand, and the transactions are read again, on their own
    number, total = d["invoice_number"], d["grand_total"]
    day = d["invoice_date"].replace("-", "")
    again = api.read(
        tally([booked("Our Supplier", theirs, "Office Supplies", number, day, total, "g9")]), company_id=c["id"]
    )
    assert again["names"]["Ledger"] == sug["names"]["Ledger"]
    cur = api.get(f"/companies/{c['id']}")
    c = api.send("PATCH", f"/companies/{c['id']}", {"version": cur["version"], "tally_import_id": again["import_id"]})
    assert c["tally_masters"]["counts"]["ledgers"] == sug["counts"]["ledgers"]  # the masters are kept
    d = api.get(f"/documents/{d['id']}")
    assert d["status"] == "needs_review" and "already in Tally" in d["status_reason"]
    view = api.get(f"/documents/{d['id']}/booking")
    assert view["in_tally"]["match"] == "same" and view["in_tally"]["party"] == "Our Supplier"

    # its number with another total is said to be just that
    dear = api.read(
        tally([booked("Our Supplier", theirs, "Office Supplies", number, day, "987654.00", "g9")]), company_id=c["id"]
    )
    c = api.send("PATCH", f"/companies/{c['id']}", {"version": c["version"], "tally_import_id": dear["import_id"]})
    assert api.get(f"/documents/{d['id']}/booking")["in_tally"]["match"] == "other_total"

    # reading the same period again replaces its bills instead of adding to them
    rest = api.read(
        tally([booked("Our Supplier", theirs, "Office Supplies", "X-1", day, "5.00", "g9")]), company_id=c["id"]
    )
    api.send("PATCH", f"/companies/{c['id']}", {"version": c["version"], "tally_import_id": rest["import_id"]})
    assert api.get(f"/documents/{d['id']}/booking")["in_tally"] is None

    # counts are audited, never a name, number or amount
    trail = json.dumps(api.get("/audit"))
    assert "tally_bills" in trail
    assert not [x for x in ("Our Supplier", "Office Supplies", str(number)) if x in trail]


def test_choices_made_while_reviewing_are_remembered(api: Api, bill: tuple[Any, Path]) -> None:
    spec, pdf = bill
    sug = api.read(masters(spec.buyer.gstin, led(f"{spec.seller.name} - Pune", "Sundry Creditors")))
    c = api.send(
        "POST",
        "/companies",
        {
            "name": spec.buyer.name,
            "gstins": sug["gstins"],
            "ledger_mapping": sug["ledger_mapping"],
            "tally_import_id": sug["import_id"],
        },
        201,
    )
    d = api.upload(c["id"], pdf)
    url = f"/documents/{d['id']}/booking"
    view = api.get(url)
    # the party is not in Tally under the printed name; the ledger that looks like it is offered, not used
    assert view["party"]["known"] is False
    assert view["party"]["similar"] == [f"{spec.seller.name} - Pune"]

    bad = api.send("PATCH", url, {"version": d["version"], "party_ledger": "Nobody"}, 422)
    assert bad["detail"]["code"] == "unknown_master"
    view = api.send("PATCH", url, {"version": d["version"], "party_ledger": f"{spec.seller.name} - pune".upper()})
    assert view["party"]["known"] is True and view["party"]["ledger"] == f"{spec.seller.name} - Pune"

    # a ledger for this bill only, then for all bills of the supplier
    view = api.send("PATCH", url, {"version": view["version"], "ledger": "repairs", "for_supplier": False})
    assert view["bill_ledger"] == "Repairs" and view["ledger_from"] == "bill" and view["supplier_ledger"] is None
    view = api.send("PATCH", url, {"version": view["version"], "ledger": "Office Supplies"})
    assert view["bill_ledger"] is None and view["ledger_from"] == "supplier"
    assert "Office Supplies" in [e["ledger"] for e in view["entries"]]
    mapping = api.get(f"/companies/{c['id']}")["ledger_mapping"]
    assert mapping["purchase_ledger_by_party"] == {f"{spec.seller.name} - Pune": "Office Supplies"}
    assert mapping["party_ledger_by_gstin"] == {spec.seller.gstin: f"{spec.seller.name} - Pune"}
    view = api.send("PATCH", url, {"version": view["version"], "ledger": ""})  # back to what the app works out
    assert view["supplier_ledger"] is None and view["ledger_from"] is None

    # with the choice undone, the client's Tally files may say again where the supplier's bills go
    theirs = tally([booked(f"{spec.seller.name} - Pune", None, "Repairs", "R-0", "20261101", "10.00", "r0")])
    seen = api.read(theirs, company_id=c["id"])
    assert seen["ledger_mapping"]["purchase_ledger_by_party"] == {f"{spec.seller.name} - Pune": "Repairs"}

    assert api.send("PATCH", url, {"version": 1, "ledger": ""}, 409)["detail"]["code"] == "stale"
    bad = api.send("PATCH", url, {"version": view["version"], "stock_items": {"not on the invoice": "X"}}, 422)
    assert bad["detail"]["code"] == "invalid_name"

    # the supplier's ledger chosen in review stands when the client's Tally files are read again
    party = f"{spec.seller.name} - Pune"
    api.send("PATCH", url, {"version": api.get(f"/documents/{d['id']}")["version"], "ledger": "Office Supplies"})
    seen = api.read(tally([booked(party, None, "Repairs", "R-1", "20261101", "10.00", "r1")]), company_id=c["id"])
    assert "purchase_ledger_by_party" not in seen["ledger_mapping"]
    assert any(n.startswith(f"Kept as chosen: {party}: bills to “Office Supplies”.") for n in seen["notes"])


def test_an_export_comes_with_the_masters_tally_lacks(api: Api, bill: tuple[Any, Path]) -> None:
    spec, pdf = bill
    sug = api.read(masters(spec.buyer.gstin))
    mapping = {**sug["ledger_mapping"], "use_inventory": True}
    body = {"name": spec.buyer.name, "gstins": sug["gstins"], "ledger_mapping": mapping}
    c = api.send("POST", "/companies", {**body, "tally_import_id": sug["import_id"]}, 201)
    d = api.upload(c["id"], pdf)
    api.send("POST", f"/documents/{d['id']}/approve", {"version": d["version"]})
    exp = api.send("POST", f"/companies/{c['id']}/exports", {}, 201)
    missing, made = exp["summary"]["masters_missing"], exp["summary"]["masters_file"]
    assert spec.seller.name in missing["Ledger"]
    assert spec.seller.name in made["created"]["Ledger"]
    # each missing name is in the file or on the list to create by hand
    for kind, names in missing.items():
        assert sorted(names) == sorted([*made["created"].get(kind, []), *made["by_hand"].get(kind, [])])

    r = api.c.get(f"/api/exports/{exp['id']}/download", headers=api.h, params={"part": "masters"})
    assert r.status_code == 200 and "Tally_masters_" in r.headers["content-disposition"]
    assert hashlib.sha256(r.content).hexdigest() == made["sha256"]
    wb = load_workbook(io.BytesIO(r.content))
    cells = {c.value for ws in wb for row in ws.iter_rows() for c in row}
    assert spec.seller.name in cells and spec.seller.gstin in cells
    # the vouchers workbook is the other file
    r = api.c.get(f"/api/exports/{exp['id']}/download", headers=api.h)
    assert hashlib.sha256(r.content).hexdigest() == exp["sha256"]

    files = list((api.state.settings.exports_dir / c["id"]).iterdir())
    assert len(files) == 2
    r = api.c.delete(f"/api/exports/{exp['id']}", headers=api.h, params={"reason": "not needed"})
    assert r.status_code == 200 and not any(f.exists() for f in files)


def test_transactions_are_added_in_the_form_after_the_masters(api: Api, bill: tuple[Any, Path]) -> None:
    spec, _ = bill
    book = masters(spec.buyer.gstin, led("Our Supplier", "Sundry Creditors", partygstin=spec.seller.gstin))
    first = api.read(book)
    v = tally([booked("Our Supplier", spec.seller.gstin, "Repairs", "A-1", "20260405", "118.00", "g1")])
    second = api.read(v, previous=first["import_id"])
    assert second["names"] == first["names"] and second["transactions"]["bills"] == 1
    assert second["ledger_mapping"]["purchase_ledger_by_party"] == {"Our Supplier": "Repairs"}
    third = api.read(book, previous=second["import_id"])  # the masters once more: the transactions still count
    assert third["transactions"]["bills"] == 1
    c = api.send("POST", "/companies", {"name": "Firm", "tally_import_id": third["import_id"]}, 201)
    with api.state.sessionmaker() as db:
        from local_api.db import TallyBill

        assert [b.party for b in db.query(TallyBill).filter_by(company_id=c["id"])] == ["Our Supplier"]
    q = {"version": c["version"], "reason": "closed", "confirm_name": "Firm"}
    assert api.c.delete(f"/api/companies/{c['id']}", headers=api.h, params=q).status_code == 200
    with api.state.sessionmaker() as db:
        assert db.query(TallyBill).count() == 0


def test_a_ledger_of_another_pan_is_never_offered_as_the_party() -> None:
    mapping = LedgerMapping(
        party_ledger_by_gstin={"27AAAFM1111M1Z5": "Shree Ganesh Metals", "24AAKFS4821M1ZV": "Shree Ganesh Surat"}
    )
    names = ["Shree Ganesh Metals", "Shree Ganesh Surat", "Shree Ganesh Stores"]
    offered = _similar_parties("Shree Ganesh", "27AAKFS4821M1ZQ", names, mapping)
    assert set(offered) == {"Shree Ganesh Surat", "Shree Ganesh Stores"}  # the same PAN, and no GSTIN known
    assert "Shree Ganesh Metals" in _similar_parties("Shree Ganesh", None, names, mapping)


def test_a_bill_with_the_same_number_and_another_total_is_not_called_the_same() -> None:
    bill = TallyBill(party="Our Supplier", number="A/1", date="2026-04-09", amount="300192.00")
    assert "already in Tally: “Our Supplier”, no. A/1, dated 09-04-2026, total ₹3,00,192." in (
        in_tally_issue((bill, "same")).message
    )
    assert "with another total" in in_tally_issue((bill, "other_total")).message


def test_an_export_asks_how_the_clients_tally_takes_the_bills(api: Api, bill: tuple[Any, Path]) -> None:
    """Each client keeps Tally its own way: the export asks, only what matters for its bills, and writes accordingly."""
    spec, pdf = bill
    extra = [
        {"metadata": {"type": "Voucher Type", "name": "Purchase GST"}, "parent": "Purchase", "isactive": True},
        {"metadata": {"type": "Voucher Type", "name": "Sales"}, "parent": "Sales", "isactive": True},
        {"metadata": {"type": "Godown", "name": "Main Location"}},
        {"metadata": {"type": "Godown", "name": "Shop"}},
    ]
    sug = api.read(masters(spec.buyer.gstin, *extra))
    mapping = {k: v for k, v in sug["ledger_mapping"].items() if k != "use_inventory"}
    body = {"name": spec.buyer.name, "gstins": sug["gstins"], "ledger_mapping": mapping}
    c = api.send("POST", "/companies", {**body, "tally_import_id": sug["import_id"]}, 201)
    d = api.upload(c["id"], pdf)
    api.send("POST", f"/documents/{d['id']}/approve", {"version": d["version"]})

    plan = api.get(f"/companies/{c['id']}/exports/plan")
    assert plan["count"] == 1 and plan["bills"] == {"purchase": 1} and plan["goods_bills"] == {"purchase": 1}
    assert plan["with_items"]["usual"] is False  # shown beside the question; the person still answers it
    assert "no stock items" in plan["with_items"]["warn_with"]
    assert plan["voucher_types"] == {"purchase": {"usual": "Purchase", "options": ["Purchase", "Purchase GST"]}}
    assert plan["godowns"] == ["Main Location", "Shop"] and plan["tds"] == {"possible": False, "usual": False}

    url = f"/companies/{c['id']}/exports"
    assert api.send("POST", url, {"choices": {"kinds": ["sales"]}}, 409)["detail"]["code"] == "nothing_to_export"
    for bad, code in (
        ({"godown": "Warehouse 9"}, "unknown_godown"),
        ({"deduct_tds": True}, "tds_unknown"),
        ({"voucher_types": {"purchase": "Sales"}}, "unknown_voucher_type"),
    ):
        assert api.send("POST", url, {"choices": bad}, 422)["detail"]["code"] == code
    assert api.send("POST", url, {"choices": {"surprise": 1}}, 422)  # unknown answers are refused

    ask = {"with_items": True, "godown": "shop", "bill_by_bill": False, "voucher_types": {"purchase": "purchase gst"}}
    exp = api.send("POST", url, {"choices": ask}, 201)
    assert exp["summary"]["choices"] == {
        "kinds": ["purchase"],
        "with_items": True,
        "godown": "Shop",  # spelled as in Tally
        "bill_by_bill": False,
        "deduct_tds": False,
        "voucher_types": {"purchase": "Purchase GST"},
    }
    r = api.c.get(f"/api/exports/{exp['id']}/download", headers=api.h)
    ws = load_workbook(io.BytesIO(r.content)).worksheets[0]
    head = [h.value for h in ws[1]]
    rows = [dict(zip(head, (x.value for x in row), strict=False)) for row in ws.iter_rows(min_row=2)]
    rows = [x for x in rows if any(v is not None for v in x.values())]
    assert {x["Voucher Type Name"] for x in rows} == {"Purchase GST"}
    assert "Item Invoice" in {x.get("Change Mode ") for x in rows}
    assert {x.get("Item Allocations - Godown Name") for x in rows if x.get("Item Name")} == {"Shop"}
    assert not any(x.get("Bill Name") for x in rows)
    usual = api.get(f"/companies/{c['id']}")["ledger_mapping"]  # the answers were for this export only
    assert usual["use_inventory"] is False and usual["godown"] != "Shop" and usual["bill_by_bill"] is True
    assert usual["voucher_type_names"]["purchase"] == "Purchase"

    with api.state.sessionmaker() as db:  # the same bill once more, this time with amounts only, remembered
        from local_api.db import Document

        doc = db.get(Document, d["id"])
        assert doc is not None
        doc.status, doc.exported_in = "approved", None
        db.commit()
    remembered = {"with_items": False, "voucher_types": {"purchase": "Purchase GST"}, "remember": True}
    exp = api.send("POST", url, {"choices": remembered}, 201)
    assert exp["summary"]["choices"]["with_items"] is False and exp["summary"]["choices"]["godown"] is None
    r = api.c.get(f"/api/exports/{exp['id']}/download", headers=api.h)
    ws = load_workbook(io.BytesIO(r.content)).worksheets[0]
    modes = {row[head.index("Change Mode ")].value for row in ws.iter_rows(min_row=2)} - {None}
    items = {row[head.index("Item Name")].value for row in ws.iter_rows(min_row=2)} - {None}
    assert modes == {"Accounting Invoice"} and not items
    usual = api.get(f"/companies/{c['id']}")["ledger_mapping"]
    assert usual["voucher_type_names"]["purchase"] == "Purchase GST" and usual["use_inventory"] is False
    log = api.get("/audit", action="company.booking_changed")
    entries = log["items"] if isinstance(log, dict) else log
    # only what changed is recorded: amounts only was already the company's way
    assert [e["details"] for e in entries] == [{"settings": ["voucher_type_names"], "from_export": exp["id"]}]

    # reading the client's Tally again does not undo what was chosen on purpose: it says where the files differ
    bought = booked("Someone", None, "Office Supplies", "T-1", "20261101", "100.00", "t1")
    again = api.read(tally([bought]), company_id=c["id"])
    assert "purchase" not in again["ledger_mapping"].get("voucher_type_names", {})
    assert any(n.startswith("Kept as chosen: Purchases as “Purchase GST” vouchers.") for n in again["notes"])


def test_review_asks_for_the_line_rates_the_export_needs(api: Api, synth: ModuleType, tmp_path: Path) -> None:
    """A bill that mixes GST rates without printing them per line, and with no HSN summary, cannot be exported as it
    is. Review says so before it is approved, not the export after."""
    from local_api.db import Document

    specs = [
        s
        for s in synth.build_corpus(40, 31, ["compact"])
        if len({i.gst_rate for i in s.items}) > 1 and not s.extra_pages_of_items and s.title == "TAX INVOICE"
    ]
    spec = specs[0]
    c = api.send("POST", "/companies", {"name": spec.buyer.name, "gstins": [spec.buyer.gstin]}, 201)
    pdf = tmp_path / "mixed.pdf"
    synth.render(spec, pdf)
    d = api.upload(c["id"], pdf)
    refused = [i for i in d["extraction"]["issues"] if i["code"] == "export_refused"]
    assert d["status"] == "blocked" and refused and "Enter the GST rate" in refused[0]["message"]
    assert refused[0]["fields"] == [f"items.{n}.gst_rate" for n in range(len(spec.items))]
    r = api.c.post(f"/api/documents/{d['id']}/approve", headers=api.h, json={"version": d["version"]})
    assert r.status_code == 409  # not approved while the export would leave it out

    # the reviewer enters each line's rate from the page; the bill can then be approved and exported
    rates = {f"items.{n}.gst_rate": str(it.gst_rate) for n, it in enumerate(spec.items)}
    d = api.send("PATCH", f"/documents/{d['id']}", {"version": d["version"], "changes": rates})
    assert not [i for i in d["extraction"]["issues"] if i["code"] == "export_refused"], d["extraction"]["issues"]
    api.send("POST", f"/documents/{d['id']}/approve", {"version": d["version"]})
    exp = api.send("POST", f"/companies/{c['id']}/exports", {}, 201)
    assert exp["summary"]["workbooks"][0]["vouchers"] == 1 and not exp["summary"]["excluded"]

    # a bill approved before review checked this (or by an older version) is held back; with nothing else to
    # export, no empty file is made
    other = tmp_path / "other.pdf"
    synth.render(next(s for s in specs[1:] if s.buyer is spec.buyer), other)
    d2 = api.upload(c["id"], other)
    with api.state.sessionmaker() as db:
        db.get(Document, d2["id"]).status = "approved"
        db.commit()
    r = api.c.post(f"/api/companies/{c['id']}/exports", headers=api.h, json={})
    assert r.status_code == 409, r.text
    detail = r.json()["detail"]
    assert detail["code"] == "nothing_to_export" and detail["held_back"] == 1
    assert "can go into Tally yet" in detail["message"] and "Enter the GST rate" in detail["message"]
    assert api.get(f"/documents/{d2['id']}")["status"] == "approved"  # still waiting, not lost


def test_the_company_remembers_every_file_read(api: Api) -> None:
    """How bills were booked is counted from every file read, not only the latest: one odd bill does not undo a year."""
    ours = "27AABCS1234F1Z"
    ours += checksum_char(ours)
    book = masters(ours, led("Our Supplier", "Sundry Creditors"))

    def bill_wise(v: dict[str, Any]) -> dict[str, Any]:
        v["ledgerentries"][0]["billallocations"] = [{"name": v["reference"], "billtype": "New Ref"}]
        return v

    year = [
        bill_wise(booked("Our Supplier", None, "Office Supplies", f"Y-{m}", f"2026{m:02d}05", "118.00", f"y{m}"))
        for m in range(4, 10)
    ]
    sug = api.read(tally(year), book)
    assert sug["ledger_mapping"]["purchase_ledger_by_party"] == {"Our Supplier": "Office Supplies"}
    assert sug["ledger_mapping"]["bill_by_bill"] is True  # the bills were raised bill by bill
    body = {"name": "Remembering Traders", "gstins": sug["gstins"], "ledger_mapping": sug["ledger_mapping"]}
    c = api.send("POST", "/companies", {**body, "tally_import_id": sug["import_id"]}, 201)

    # a month later, one bill booked another way and on account: the year read before still counts
    odd = booked("Our Supplier", None, "Repairs", "L-1", "20261105", "50.00", "l1")
    later = api.read(tally([odd]), company_id=c["id"])
    m = later["ledger_mapping"]
    assert m["purchase_ledger_by_party"] == {"Our Supplier": "Office Supplies"} and m["bill_by_bill"] is True
    assert later["counts"]["bills_before"] == 6
    assert (later["transactions"]["bills"], later["transactions"]["bills_before"]) == (1, 6)
    c = api.send("PATCH", f"/companies/{c['id']}", {"version": c["version"], "tally_import_id": later["import_id"]})
    with api.state.sessionmaker() as db:
        rows = db.query(TallyBill).filter(TallyBill.company_id == c["id"]).all()
        assert len(rows) == 7 and all(r.habit for r in rows)
        assert sorted(r.habit["bill_wise"] for r in rows) == [False, *[True] * 6]

    # the masters read again on their own still know how the bills were booked
    again = api.read(book, company_id=c["id"])
    assert again["ledger_mapping"]["purchase_ledger_by_party"] == {"Our Supplier": "Office Supplies"}
    assert again["ledger_mapping"]["bill_by_bill"] is True


def test_names_changed_in_tally_are_followed(api: Api, bill: tuple[Any, Path]) -> None:
    """Tally keeps a master's id when its name changes: what was learned and chosen goes on under the new name."""
    spec, pdf = bill
    ours, theirs = spec.buyer.gstin, spec.seller.gstin

    def book(party: str, ledger: str) -> bytes:
        return masters(
            ours,
            {**led(party, "Sundry Creditors", partygstin=theirs), "guid": "c-1"},
            {**led(ledger, "Indirect Expenses"), "guid": "c-2"},
        )

    old = [booked("Our Supplier", theirs, "Stationery", f"O-{i}", "20260405", "118.00", f"g{i}") for i in range(3)]
    sug = api.read(book("Our Supplier", "Stationery"), tally(old))
    body = {"name": spec.buyer.name, "gstins": sug["gstins"], "ledger_mapping": sug["ledger_mapping"]}
    c = api.send("POST", "/companies", {**body, "tally_import_id": sug["import_id"]}, 201)
    d = api.upload(c["id"], pdf)
    api.send(
        "PATCH",
        f"/documents/{d['id']}/booking",
        {"version": d["version"], "ledger": "Stationery", "for_supplier": False},
    )

    again = api.read(book("Our Supplier Pvt Ltd", "Printing"), company_id=c["id"])
    assert again["renamed"] == {"Ledger": {"Our Supplier": "Our Supplier Pvt Ltd", "Stationery": "Printing"}}
    assert again["notes"][0].startswith("Renamed in Tally, and followed here:")
    m = again["ledger_mapping"]
    assert m["purchase_ledger_by_party"] == {"Our Supplier Pvt Ltd": "Printing"}  # from the bills read before
    assert m["party_ledger_by_gstin"] == {theirs: "Our Supplier Pvt Ltd"}
    new = {**c["ledger_mapping"], **m}
    c = api.get(f"/companies/{c['id']}")
    api.send(
        "PATCH",
        f"/companies/{c['id']}",
        {"version": c["version"], "ledger_mapping": new, "tally_import_id": again["import_id"]},
    )
    with api.state.sessionmaker() as db:
        rows = db.query(TallyBill).filter(TallyBill.company_id == c["id"]).all()
        assert {(r.party, r.habit["expense"]) for r in rows} == {("Our Supplier Pvt Ltd", "Printing")}
    view = api.get(f"/documents/{d['id']}/booking")
    assert view["bill_ledger"] == "Printing" and view["supplier_ledger"] == "Printing"
    assert view["party"]["known"] and view["history"]["bills"] == 3
    trail = json.dumps(api.get("/audit"))
    assert "renamed_in_tally" in trail and "Our Supplier" not in trail and "Printing" not in trail


def test_two_periods_read_one_after_the_other_both_count(api: Api) -> None:
    ours = "27AABCS1234F1Z"
    ours += checksum_char(ours)
    book = masters(ours, led("Our Supplier", "Sundry Creditors"))
    first = [booked("Our Supplier", None, "Repairs", f"A-{i}", f"202604{i + 10}", "10.00", f"a{i}") for i in range(4)]
    second = [booked("Our Supplier", None, "Repairs", f"B-{i}", f"202607{i + 10}", "10.00", f"b{i}") for i in range(2)]
    one = api.read(book, tally(first))
    two = api.read(tally(second), previous=one["import_id"])
    tx = two["transactions"]
    assert (tx["bills"], tx["vouchers"], tx["bills_before"]) == (6, 6, 0)
    assert (tx["date_from"], tx["date_to"]) == ("2026-04-10", "2026-07-11")
    three = api.read(book, previous=two["import_id"])  # the masters once more: the transactions stay
    assert three["transactions"]["bills"] == 6
    body = {"name": "Two Halves", "gstins": one["gstins"], "ledger_mapping": one["ledger_mapping"]}
    c = api.send("POST", "/companies", {**body, "tally_import_id": three["import_id"]}, 201)
    with api.state.sessionmaker() as db:
        assert db.query(TallyBill).filter(TallyBill.company_id == c["id"]).count() == 6
    mem = api.get(f"/companies/{c['id']}/memory")
    assert mem["bills"] == {"kept": 6, "counted": 6, "without_ways": 0}
    assert mem["coverage"]["missing_months"] == ["2026-05", "2026-06"]

    # ledgers made in Tally since the masters were read are pointed out
    new = api.read(
        tally([booked("New Supplier", None, "Repairs", "N-1", "20260801", "5.00", "n1")]), company_id=c["id"]
    )
    assert any("“New Supplier”" in n and "Read the masters again" in n for n in new["notes"])


def test_what_the_app_knows_can_be_seen_and_given_back_to_tally(api: Api, bill: tuple[Any, Path]) -> None:
    spec, pdf = bill
    ours, theirs = spec.buyer.gstin, spec.seller.gstin
    book = masters(ours, led("Our Supplier", "Sundry Creditors", partygstin=theirs))
    old = [
        booked("Our Supplier", theirs, "Office Supplies", f"O-{i}", f"202604{i + 10}", "1.18", f"g{i}")
        for i in range(6)
    ]
    sug = api.read(book, tally(old))
    body = {"name": spec.buyer.name, "gstins": sug["gstins"], "ledger_mapping": sug["ledger_mapping"]}
    c = api.send("POST", "/companies", {**body, "tally_import_id": sug["import_id"]}, 201)
    url = f"/companies/{c['id']}"
    mem = api.get(f"{url}/memory")
    assert not any(h["chosen_on"] for h in mem["habits"])  # what the files said is not a choice made here
    wise = next(h for h in mem["habits"] if h["key"] == "bill_by_bill")
    assert (wise["bills"], wise["of"], wise["agrees"]) == (6, 6, True)
    assert mem["suppliers"][0]["seen"] == [{"ledger": "Office Supplies", "bills": 6}]

    # changed by hand in the company form: a choice, that reading the files again leaves alone
    m = {**c["ledger_mapping"], "bill_by_bill": True, "purchase_ledger_by_party": {"Our Supplier": "Repairs"}}
    c = api.send("PATCH", url, {"version": c["version"], "ledger_mapping": m})
    again = api.read(book, tally(old), company_id=c["id"])
    assert "bill_by_bill" not in again["ledger_mapping"] and "purchase_ledger_by_party" not in again["ledger_mapping"]
    assert sum(n.startswith("Kept as chosen:") for n in again["notes"]) == 2
    mem = api.get(f"{url}/memory")
    supplier = mem["suppliers"][0]
    assert supplier["ledger"] == "Repairs" and supplier["chosen_on"] and supplier["can_follow"]

    # and given back to Tally, one by one
    follow = f"{url}/memory/follow"
    ask = {"version": c["version"], "key": "purchase_ledger_by_party", "name": "Our Supplier"}
    out = api.send("POST", follow, ask)
    assert out["ledger_mapping"]["purchase_ledger_by_party"] == {"Our Supplier": "Office Supplies"}
    assert api.send("POST", follow, ask, 409)["detail"]["code"] == "stale"
    out = api.send("POST", follow, {"version": out["version"], "key": "bill_by_bill"})
    assert out["ledger_mapping"]["bill_by_bill"] is False and not any(h["chosen_on"] for h in out["habits"])
    v = out["version"]
    assert (
        api.send("POST", follow, {"version": v, "key": "use_inventory"}, 409)["detail"]["code"] == "tally_does_not_say"
    )
    assert api.send("POST", follow, {"version": v, "key": "purchase_ledger_by_party"}, 422)
    trail = json.dumps(api.get("/audit"))
    assert "company.booking_changed" in trail and "Our Supplier" not in trail

    # a bill far above the six in Tally (₹1.18 each) is held for a look, with the supplier's past beside it
    d = api.upload(c["id"], pdf)
    issue = next(i for i in d["extraction"]["issues"] if i["code"] == "unusual_total")
    assert issue["severity"] == "warning" and d["status"] in ("needs_review", "blocked")
    past = api.get(f"/documents/{d['id']}/booking")["history"]
    assert (
        past["bills"] == 6 and past["high"] == "1.18" and past["ledgers"] == [{"ledger": "Office Supplies", "bills": 6}]
    )
    api.send("POST", f"/documents/{d['id']}/approve", {"version": d["version"]})  # a warning does not stop a person


def test_only_people_of_the_company_see_what_the_app_knows(api: Api) -> None:
    c = api.send("POST", "/companies", {"name": "Private Client", "gstins": []}, 201)
    assert api.get(f"/companies/{c['id']}/memory")["habits"] == []
    assert api.c.get(f"/api/companies/{c['id']}/memory").status_code == 401
    made = api.send(
        "POST",
        "/users",
        {"username": "ravi", "display_name": "Ravi", "role": "user", "password": "Correct-Horse-43"},
        201,
    )
    assert made
    r = api.c.post("/api/auth/login", json={"username": "ravi", "password": "Correct-Horse-43"})
    h = {"Authorization": f"Bearer {r.json()['token']}"}
    assert api.c.get(f"/api/companies/{c['id']}/memory", headers=h).status_code in (403, 404)
    body = {"version": c["version"], "key": "bill_by_bill"}
    assert api.c.post(f"/api/companies/{c['id']}/memory/follow", headers=h, json=body).status_code == 403


def test_the_only_purchase_ledger_serves_bills_with_gst_too(api: Api, bill: tuple[Any, Path]) -> None:
    ours = bill[0].buyer.gstin
    party = led("Small Shop", "Sundry Creditors")
    vouchers = [booked("Small Shop", None, "Purchase", f"S-{i}", "20260410", "500.00", f"g{i}") for i in range(3)]
    sug = api.read(masters(ours, party), tally(vouchers))
    m = sug["ledger_mapping"]
    assert (m["purchase_ledger"], m["purchase_ledger_interstate"], m["purchase_ledger_exempt"]) == (
        "Purchase",
        None,
        "Purchase",
    )
    assert not any("No purchase ledger" in n for n in sug["notes"])


# ------------------------------------------------------------------------------------------ what a fresh reviewer broke
def create(api: Api, name: str, sug: Any, mapping: dict[str, Any] | None = None) -> Any:
    body = {"name": name, "gstins": sug["gstins"], "ledger_mapping": mapping or sug["ledger_mapping"]}
    return api.send("POST", "/companies", {**body, "tally_import_id": sug["import_id"]}, 201)


def take_over(api: Api, c: Any, sug: Any) -> Any:
    """Save what the form shows after a reading, with nothing changed by hand."""
    now = api.get(f"/companies/{c['id']}")
    mapping = combined(now["ledger_mapping"], sug["ledger_mapping"])
    body = {"version": now["version"], "ledger_mapping": mapping, "tally_import_id": sug["import_id"]}
    return api.send("PATCH", f"/companies/{c['id']}", body)


def chosen(api: Api, c: Any) -> Any:
    with api.state.sessionmaker() as db:
        return db.get(Company, c["id"]).decided


WEEKS = ["20260501", "20260508", "20260515", "20260522", "20260529", "20260605"]


def supplied(gstin: str, ledger: str, mark: str, days: list[str]) -> bytes:
    return tally(
        [booked("Our Supplier", gstin, ledger, f"{mark}-{i}", d, "118.00", f"{mark}{i}") for i, d in enumerate(days)]
    )


APRIL = [f"202604{d}" for d in range(10, 20)]


def test_masters_then_transactions_in_one_form_are_not_choices(api: Api, bill: tuple[Any, Path]) -> None:
    ours, theirs = bill[0].buyer.gstin, bill[0].seller.gstin
    one = api.read(masters(ours, led("Our Supplier", "Sundry Creditors", partygstin=theirs)))
    two = api.read(supplied(theirs, "Repairs", "r", APRIL), previous=one["import_id"])
    c = create(api, "In order", two | {"gstins": one["gstins"]}, combined(one["ledger_mapping"], two["ledger_mapping"]))
    assert chosen(api, c) is None  # nothing was typed by a person


def test_a_ledger_added_by_hand_is_not_taken_for_gone(api: Api, bill: tuple[Any, Path]) -> None:
    spec, pdf = bill
    theirs = spec.seller.gstin
    book = masters(spec.buyer.gstin, led("Our Supplier", "Sundry Creditors", partygstin=theirs))
    c = create(api, spec.buyer.name, api.read(book, supplied(theirs, "Repairs", "r", APRIL)))
    added = [{"kind": "Ledger", "name": "Machine Upkeep", "under": "Indirect Expenses", "gstin": None}]
    api.send("PATCH", f"/companies/{c['id']}", {"version": c["version"], "added_masters": added})
    d = api.upload(c["id"], pdf)
    api.send("PATCH", f"/documents/{d['id']}/booking", {"version": d["version"], "ledger": "Machine Upkeep"})
    for files in ([supplied(theirs, "Repairs", "s", ["20260520"])], [book]):  # transactions alone, then masters alone
        s = api.read(*files, company_id=c["id"])
        assert not any("no longer in Tally" in n for n in s["notes"])
        c = take_over(api, c, s)
        assert c["ledger_mapping"]["purchase_ledger_by_party"] == {"Our Supplier": "Machine Upkeep"}


def test_a_supplier_back_on_the_purchase_ledger_is_followed(api: Api, bill: tuple[Any, Path]) -> None:
    spec, pdf = bill
    theirs = spec.seller.gstin
    book = masters(spec.buyer.gstin, led("Our Supplier", "Sundry Creditors", partygstin=theirs))
    c = create(api, spec.buyer.name, api.read(book, supplied(theirs, "Repairs", "r", APRIL)))
    s = api.read(supplied(theirs, "Purchase", "p", WEEKS), company_id=c["id"])
    assert any("The new way is used" in n for n in s["notes"])
    c = take_over(api, c, s)
    assert c["ledger_mapping"]["purchase_ledger_by_party"] == {"Our Supplier": "*"}
    d = api.upload(c["id"], pdf)
    assert "Repairs" not in [e["ledger"] for e in api.get(f"/documents/{d['id']}/booking")["entries"]]


def test_a_ledger_gone_from_tally_holds_the_bills_that_use_it(api: Api, bill: tuple[Any, Path]) -> None:
    spec, pdf = bill
    theirs = spec.seller.gstin

    def book(*more: dict[str, Any]) -> bytes:
        return masters(spec.buyer.gstin, led("Our Supplier", "Sundry Creditors", partygstin=theirs), *more)

    old = book(led("Courier", "Indirect Expenses", guid="x1"))
    c = create(api, spec.buyer.name, api.read(old, supplied(theirs, "Courier", "c", APRIL)))
    waiting = api.upload(c["id"], pdf)
    assert not any(i["code"] == "gone_from_tally" for i in waiting["extraction"]["issues"])
    s = api.read(book(led("Postage and Courier", "Indirect Expenses", guid="x2")), company_id=c["id"])
    assert any("No longer in Tally" in n and "“Courier”" in n for n in s["notes"])
    c = take_over(api, c, s)
    assert api.get(f"/companies/{c['id']}/memory")["gone"] == ["Our Supplier: bills to “Courier”"]
    d = api.get(f"/documents/{waiting['id']}")
    held = next(i["message"] for i in d["extraction"]["issues"] if i["code"] == "gone_from_tally")
    assert d["status"] == "needs_review" and "“Courier”, which Tally no longer has" in held
    # another ledger chosen in review settles it
    url = f"/documents/{d['id']}/booking"
    out = api.send("PATCH", url, {"version": d["version"], "ledger": "Postage and Courier"})
    d = api.get(f"/documents/{d['id']}")
    assert d["version"] == out["version"]
    assert not any(i["code"] == "gone_from_tally" for i in d["extraction"]["issues"])
    assert api.get(f"/companies/{c['id']}/memory")["gone"] == []


def test_inventory_masters_alone_keep_what_is_known_of_ledgers(api: Api, bill: tuple[Any, Path]) -> None:
    ours, theirs = bill[0].buyer.gstin, bill[0].seller.gstin
    party = led("Our Supplier", "Sundry Creditors", partygstin=theirs)
    book = masters(ours, party, led("Courier", "Indirect Expenses", guid="x1"))
    c = create(api, "In parts", api.read(book, supplied(theirs, "Courier", "c", APRIL)))
    items = tally([{"metadata": {"type": "Stock Item", "name": "Pipe"}, "guid": "s1"}])
    c = take_over(api, c, api.read(items, company_id=c["id"]))
    names = api.get(f"/companies/{c['id']}/masters")["names"]
    assert "Courier" in names["Ledger"] and names["Stock item"] == ["Pipe"]
    s = api.read(masters(ours, party, led("Courier Charges", "Indirect Expenses", guid="x1")), company_id=c["id"])
    assert s["renamed"] == {"Ledger": {"Courier": "Courier Charges"}}


def test_old_bills_do_not_judge_a_bill_of_today(api: Api, bill: tuple[Any, Path]) -> None:
    spec, pdf = bill
    theirs = spec.seller.gstin
    book = masters(spec.buyer.gstin, led("Our Supplier", "Sundry Creditors", partygstin=theirs))
    old = [booked("Our Supplier", theirs, "Repairs", f"O-{i}", f"202204{i + 10}", "1.18", f"g{i}") for i in range(6)]
    c = create(api, spec.buyer.name, api.read(book, tally(old)))
    d = api.upload(c["id"], pdf)
    assert not any(i["code"] == "unusual_total" for i in d["extraction"]["issues"])
    assert api.get(f"/documents/{d['id']}/booking")["history"] is None


# ---------------------------------------------------------------------------------------- and on its second look
PIPE = {"metadata": {"type": "Stock Item", "name": "Pipe"}, "baseunits": "Nos"}


def form_after(api: Api, sug: Any, c: Any = None) -> dict[str, Any]:
    """The settings the company form shows after a reading."""
    now = api.get(f"/companies/{c['id']}")["ledger_mapping"] if c else {}
    return as_applied(now, Suggestion.model_validate(sug), keep_answers=c is not None)


def store(api: Api, c: Any, sug: Any, **typed: Any) -> Any:
    now = api.get(f"/companies/{c['id']}")
    body = {"version": now["version"], "ledger_mapping": form_after(api, sug, c) | typed}
    return api.send("PATCH", f"/companies/{c['id']}", {**body, "tally_import_id": sug["import_id"]})


def months(ledger: str, month: int, count: int, mark: str, party: str = "Our Supplier") -> list[dict[str, Any]]:
    days = [f"2026{month:02d}{i + 1:02d}" for i in range(count)]
    return [booked(party, None, ledger, f"{mark}-{i}", d, "118.00", f"{mark}{i}") for i, d in enumerate(days)]


def with_stock(v: dict[str, Any], godown: str = "Main Location") -> dict[str, Any]:
    line = {
        "stockitemname": "Pipe",
        "amount": "-118.00",
        "accountingallocations": [{"ledgername": "Purchase", "amount": "-118.00"}],
        "batchallocations": [{"godownname": godown}],
    }
    return {**v, "allinventoryentries": [line], "ledgerentries": v["ledgerentries"][:1]}


def with_gst(v: dict[str, Any], ledger: str, half: str) -> dict[str, Any]:
    total = 100 + 2 * Decimal(half)
    rows = [("Our Supplier", f"{total:.2f}"), (ledger, "-100.00"), ("CGST", f"-{half}"), ("SGST", f"-{half}")]
    return {**v, "ledgerentries": [{"ledgername": n, "amount": a} for n, a in rows]}


def godown(name: str, **kw: Any) -> dict[str, Any]:
    return {"metadata": {"type": "Godown", "name": name}, **kw}


SUPPLIER = led("Our Supplier", "Sundry Creditors")


def test_an_answer_against_the_files_is_kept_though_it_is_the_usual_one(api: Api, bill: tuple[Any, Path]) -> None:
    s = api.read(masters(bill[0].buyer.gstin, SUPPLIER, PIPE))
    assert form_after(api, s)["use_inventory"] is True  # proposed: Tally has stock items
    c = create(api, "Answered", s, form_after(api, s) | {"use_inventory": False})
    assert "use_inventory" in chosen(api, c)
    s = api.read(tally([with_stock(v) for v in months("Purchase", 6, 3, "s")]), company_id=c["id"])
    assert any("Kept as chosen: goods bills as amounts only" in n for n in s["notes"])
    assert store(api, c, s)["ledger_mapping"]["use_inventory"] is False


def test_putting_a_setting_back_in_the_form_is_a_choice(api: Api, bill: tuple[Any, Path]) -> None:
    first = api.read(masters(bill[0].buyer.gstin, SUPPLIER), tally(months("Purchase", 4, 6, "a")))
    c = create(api, "Put back", first, form_after(api, first))
    assert chosen(api, c) is None
    s = api.read(tally([with_stock(v) for v in months("Purchase", 6, 28, "s")]), company_id=c["id"])
    assert any("Changed by these files: goods bills with stock items" in n for n in s["notes"])
    c = store(api, c, s, use_inventory=False)  # back to what it was
    assert list(chosen(api, c)) == ["use_inventory"]


def test_an_open_question_changes_nothing_and_says_nothing(api: Api, bill: tuple[Any, Path]) -> None:
    book = masters(bill[0].buyer.gstin, SUPPLIER, led("Purchase B", "Purchase Accounts"))
    first = api.read(book, tally([with_gst(v, "Purchase", "9.00") for v in months("Purchase", 4, 6, "a")]))
    c = create(api, "Question", first, form_after(api, first))
    s = api.read(tally([with_gst(v, "Purchase B", "9.00") for v in months("Purchase", 6, 9, "b")]), company_id=c["id"])
    assert "ledger:purchase" in [q["id"] for q in s["questions"]]
    assert not any("Changed by these files" in n for n in s["notes"])
    after = store(api, c, s)["ledger_mapping"]
    assert after["purchase_ledger"] == c["ledger_mapping"]["purchase_ledger"] == "Purchase"
    assert chosen(api, c) is None  # the form kept it, nobody chose it


def test_one_ledger_for_every_rate_ends_the_ledgers_per_rate(api: Api, bill: tuple[Any, Path]) -> None:
    rated = [led("Purchase 5%", "Purchase Accounts"), led("Purch GST 18%", "Purchase Accounts")]
    old = [with_gst(v, "Purchase 5%", "2.50") for v in months("Purchase", 4, 5, "a")]
    old += [with_gst(v, "Purch GST 18%", "9.00") for v in months("Purchase", 4, 5, "b")]
    first = api.read(masters(bill[0].buyer.gstin, SUPPLIER, *rated), tally(old))
    c = create(api, "Rates", first, form_after(api, first))
    assert c["ledger_mapping"]["overrides"] == {"purchase:18": "Purch GST 18%", "purchase:5": "Purchase 5%"}
    new = [with_gst(v, "Purchase", "9.00") for m in (6, 7) for v in months("Purchase", m, 28, f"c{m}")]
    s = api.read(tally(new), company_id=c["id"])
    assert any("purchase at 18% to “Purchase”. Before: purchase at 18% to “Purch GST 18%”" in n for n in s["notes"])
    # no bill at 5% went elsewhere, so that one stands
    after = store(api, c, s)["ledger_mapping"]
    assert after["overrides"] == {"purchase:18": "Purchase", "purchase:5": "Purchase 5%"}


def test_a_new_supplier_does_not_get_last_years_ledger(api: Api, bill: tuple[Any, Path]) -> None:
    ours, other = bill[0].buyer.gstin, led("New Supplier", "Sundry Creditors")
    first = api.read(
        masters(ours, SUPPLIER, led("Freight", "Direct Expenses", guid="p1")), tally(months("Freight", 1, 3, "x"))
    )
    c = create(api, "Year end", first, form_after(api, first))
    now = [led("Freight 2025-26", "Direct Expenses", guid="p1"), led("Freight", "Direct Expenses", guid="p2")]
    bills = months("Freight 2025-26", 1, 3, "x") + months("Freight 2025-26", 3, 4, "n", "New Supplier")
    s = api.read(masters(ours, SUPPLIER, other, *now), tally(bills), company_id=c["id"])
    rules = store(api, c, s)["ledger_mapping"]["purchase_ledger_by_party"]
    assert rules == {"Our Supplier": "Freight", "New Supplier": "Freight"}


def test_a_godown_gone_from_tally_does_not_come_back(api: Api, bill: tuple[Any, Path]) -> None:
    ours = bill[0].buyer.gstin
    old = tally([with_stock(v, "Shop") for v in months("Purchase", 4, 6, "x")])
    first = api.read(masters(ours, SUPPLIER, godown("Main Location"), godown("Shop")), old)
    c = create(api, "Godown", first, form_after(api, first))
    c = api.send(
        "PATCH",
        f"/companies/{c['id']}",
        {"version": c["version"], "ledger_mapping": {**c["ledger_mapping"], "godown": "Showroom"}},
    )
    book = masters(ours, SUPPLIER, godown("Main Location", guid="g1"), godown("Showroom", guid="g2"))
    s = api.read(book, company_id=c["id"])
    assert not any("Shop”" in n for n in s["notes"])
    c = store(api, c, s)
    assert c["ledger_mapping"]["godown"] == "Showroom" and not c["ledger_mapping"]["godown_by_party"]


@pytest.mark.parametrize("way", ["form", "list", "follow"])
def test_a_held_bill_is_let_go_when_the_cause_is(api: Api, bill: tuple[Any, Path], way: str) -> None:
    spec, pdf = bill
    theirs = spec.seller.gstin
    party = led("Our Supplier", "Sundry Creditors", partygstin=theirs)
    first = api.read(
        masters(spec.buyer.gstin, party, led("Courier", "Indirect Expenses")), supplied(theirs, "Courier", "c", APRIL)
    )
    c = create(api, spec.buyer.name, first, form_after(api, first))
    d = api.upload(c["id"], pdf)
    c = store(api, c, api.read(masters(spec.buyer.gstin, party), company_id=c["id"]))

    def held() -> bool:
        return any(i["code"] == "gone_from_tally" for i in api.get(f"/documents/{d['id']}")["extraction"]["issues"])

    assert held()
    added = [{"kind": "Ledger", "name": "Courier", "under": "Indirect Expenses", "gstin": None}]
    if way == "form":
        api.send("PATCH", f"/companies/{c['id']}", {"version": c["version"], "added_masters": added})
    elif way == "list":
        api.send("POST", f"/companies/{c['id']}/masters", {"masters": added})
    else:
        # transactions since then show another ledger; Follow Tally takes it
        s = api.read(supplied(theirs, "Repairs", "r", WEEKS), company_id=c["id"])
        c = store(api, c, s, purchase_ledger_by_party={"Our Supplier": "Courier"})
        assert held()
        body = {"version": c["version"], "key": "purchase_ledger_by_party", "name": "Our Supplier"}
        api.send("POST", f"/companies/{c['id']}/memory/follow", body)
    assert not held()


def test_accounting_masters_alone_keep_what_is_known_of_items(api: Api, bill: tuple[Any, Path]) -> None:
    ours = bill[0].buyer.gstin
    first = api.read(masters(ours, SUPPLIER, PIPE, {"metadata": {"type": "Unit", "name": "Nos"}}))
    c = create(api, "Items", first, form_after(api, first))
    store(api, c, api.read(masters(ours, SUPPLIER), company_id=c["id"]))
    with api.state.sessionmaker() as db:
        kept = db.get(Company, c["id"]).tally_masters
    assert kept["item_units"] == {"Pipe": "Nos"} and kept["counts"]["stock_items"] == 1


def test_a_supplier_that_went_another_way_for_a_few_days_is_told(api: Api, bill: tuple[Any, Path]) -> None:
    first = api.read(masters(bill[0].buyer.gstin, SUPPLIER), tally(months("Repairs", 4, 10, "a")))
    c = create(api, "Few days", first, form_after(api, first))
    s = api.read(tally(months("Purchase", 6, 6, "b")), company_id=c["id"])
    told = [n for n in s["notes"] if "the last 6 bills: Our Supplier: bills to the purchase ledger" in n]
    assert len(told) == 1 and "the setting is not changed" in told[0]
    c = store(api, c, s)
    assert c["ledger_mapping"]["purchase_ledger_by_party"] == {"Our Supplier": "Repairs"} and chosen(api, c) is None
    seen = api.get(f"/companies/{c['id']}/memory")["suppliers"]
    assert "Changed since 01-06-2026" in next(x["changed"] for x in seen if x["party"] == "Our Supplier")
    # once it is changed here, it is not told again
    c = store(
        api,
        c,
        api.read(tally(months("Purchase", 6, 6, "b")), company_id=c["id"]),
        purchase_ledger_by_party={"Our Supplier": "*"},
    )
    s = api.read(tally(months("Purchase", 6, 6, "b")), company_id=c["id"])
    assert not any("the last 6 bills" in n for n in s["notes"])
