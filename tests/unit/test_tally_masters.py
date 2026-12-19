"""Reading a TallyPrime masters export (synthetic: built here in Tally's JSON shape, never a client's file)."""

from __future__ import annotations

import codecs
import json
from decimal import Decimal
from typing import Any

import pytest
from invoice_engine.gstin import checksum_char
from invoice_engine.models import ExtractedInvoice, Field, LineItem, Method
from tally_templates.masters import (
    TallyMastersError,
    gst_rates,
    master_names,
    missing_masters,
    rate_mismatches,
    read_masters,
    suggest,
)
from tally_templates.vouchers import LedgerMapping


def gstin(state: str, pan: str) -> str:
    first = f"{state}{pan}1Z"
    return first + checksum_char(first)


OURS = gstin("27", "AABCS1234F")
PARTY_A = gstin("27", "AAPFS4521K")
PARTY_B = gstin("07", "AAMCN2233F")
SHARED = gstin("29", "AAGCR5544N")


def group(name: str, parent: str | None = None, reserved: str | None = None) -> dict[str, Any]:
    m: dict[str, Any] = {"metadata": {"type": "Group", "name": name, "reservedname": reserved or ""}}
    if parent:
        m["parent"] = parent
    return m


def ledger(name: str, parent: str, **extra: Any) -> dict[str, Any]:
    return {"metadata": {"type": "Ledger", "name": name, "reservedname": ""}, "parent": parent, **extra}


def party(name: str, parent: str, g: str, *, in_reg_details: bool = False, mailing: str | None = None) -> dict:  # type: ignore[type-arg]
    m = ledger(name, parent, taxtype="Others")
    if in_reg_details:  # some ledgers carry the GSTIN only in their date-wise registration details
        m["ledgstregdetails"] = [{"applicablefrom": "20260401", "gstregistrationtype": "Regular", "gstin": g}]
    else:
        m["partygstin"] = g
    if mailing:
        m["ledmailingdetails"] = [{"applicablefrom": "20260401", "mailingname": mailing}]
    return m


def duty(name: str, head: str) -> dict[str, Any]:
    return ledger(name, "Duties & Taxes", taxtype="GST", gstdutyhead=head)


def voucher_type(name: str, parent: str, active: bool = True) -> dict[str, Any]:
    return {
        "metadata": {"type": "Voucher Type", "name": name, "reservedname": ""},
        "parent": parent,
        "isactive": active,
    }


BASE_GROUPS = [
    group("Current Assets"),
    group("Current Liabilities"),
    group("Sales Accounts", reserved="Sales Accounts"),
    group("Purchase Accounts", reserved="Purchase Accounts"),
    group("Duties & Taxes", "Current Liabilities", "Duties & Taxes"),
    group("Sundry Debtors", "Current Assets", "Sundry Debtors"),
    group("Sundry Creditors", "Current Liabilities", "Sundry Creditors"),
    group("Debtors - Mumbai", "Sundry Debtors"),  # a firm's own sub-group
]


def export(msgs: list[dict[str, Any]], *, encoding: str = "utf-16") -> bytes:
    text = json.dumps({"tallymessage": msgs}, ensure_ascii=False)
    if encoding == "utf-16":
        return codecs.BOM_UTF16_LE + text.encode("utf-16-le")  # how TallyPrime writes it
    return text.encode(encoding)


def demo_company() -> list[dict[str, Any]]:
    return [
        *BASE_GROUPS,
        {
            "metadata": {"type": "TaxUnit", "name": "Maharashtra Registration", "taxtype": "GST"},
            "gstregnumber": OURS,
            "gstregistrationdetails": [{"fromdate": "20260401", "state": "Maharashtra"}],
        },
        {"metadata": {"type": "TaxUnit", "name": "Default Tax Unit"}},
        ledger("Sales Account - Local GST", "Sales Accounts"),
        ledger("Sales Account - Interstate GST", "Sales Accounts"),
        ledger("Purchase Account - Local GST", "Purchase Accounts"),
        ledger("Purchase Account - Interstate GST", "Purchase Accounts"),
        duty("CGST", "CGST"),
        duty("SGST", "SGST/UTGST"),
        duty("IGST", "IGST"),
        ledger("Round Off", "Indirect Expenses"),
        party("Demo Retail Stores - Pune", "Debtors - Mumbai", PARTY_A, mailing="Demo Retail Stores"),
        party("Sample Supplies - Delhi", "Sundry Creditors", PARTY_B, in_reg_details=True),
        party("Reddy Tech (customer)", "Sundry Debtors", SHARED),
        party("Reddy Tech (supplier)", "Sundry Creditors", SHARED),
        party("Bad GSTIN Traders", "Sundry Creditors", "27AAAAA0000A1Z0"),
        {
            "metadata": {"type": "Unit", "name": "Nos"},
            "reportinguqcdetails": [{"applicablefrom": "20260401", "reportinguqcname": "NOS-NUMBERS"}],
        },
        {"metadata": {"type": "Stock Item", "name": "Smartphone X1"}, "baseunits": "Nos"},
        voucher_type("Sales", "Sales"),
        voucher_type("Purchase", "Purchase"),
        voucher_type("Credit Note", "Credit Note"),
        voucher_type("Debit Note", "Debit Note"),
        voucher_type("Sales Order", "Sales Order", active=False),
    ]


def test_reads_tally_utf16_export_and_fills_the_company() -> None:
    s = suggest(read_masters(export(demo_company())))
    assert s.gstins == [OURS] and s.state_code == "27" and s.pans == ["AABCS1234F"]
    m = s.ledger_mapping
    assert m["sales_ledger"] == "Sales Account - Local GST"
    assert m["sales_ledger_interstate"] == "Sales Account - Interstate GST"
    assert m["purchase_ledger"] == "Purchase Account - Local GST"
    assert m["purchase_ledger_interstate"] == "Purchase Account - Interstate GST"
    for d in ("input", "output"):
        assert (m[f"{d}_cgst"], m[f"{d}_sgst"], m[f"{d}_utgst"], m[f"{d}_igst"]) == ("CGST", "SGST", "SGST", "IGST")
    assert m["round_off_ledger"] == "Round Off"
    assert m["unit_aliases"] == {"NOS": "Nos", "PCS": "Pcs", "KGS": "Kgs"}
    assert m["voucher_type_names"] == {
        "sales": "Sales",
        "purchase": "Purchase",
        "credit_note": "Credit Note",
        "debit_note": "Debit Note",
    }
    LedgerMapping.model_validate(m)  # a valid ledger setting as it stands


def test_parties_are_linked_by_gstin_only_when_unambiguous() -> None:
    s = suggest(read_masters(export(demo_company())))
    links = s.ledger_mapping["party_ledger_by_gstin"]
    # a sub-group of Sundry Debtors counts; a GSTIN only in the registration details counts
    assert links == {PARTY_A: "Demo Retail Stores - Pune", PARTY_B: "Sample Supplies - Delhi"}
    assert SHARED not in links and any("more than one ledger" in n for n in s.notes)
    assert s.ledger_mapping["party_ledger_by_name"] == {"Demo Retail Stores": "Demo Retail Stores - Pune"}
    assert s.counts["parties_linked"] == 2


@pytest.mark.parametrize("encoding", ["utf-16", "utf-8", "utf-8-sig"])
def test_encodings(encoding: str) -> None:
    assert read_masters(export(demo_company(), encoding=encoding)).gst_registrations[0].gstin == OURS


def test_tally_envelope_is_found() -> None:
    raw = json.dumps({"envelope": {"body": {"importdata": {"requestdata": {"tallymessage": demo_company()}}}}})
    assert len(read_masters(raw.encode()).ledgers) > 5


def test_rate_wise_ledgers_become_a_template() -> None:
    msgs = [
        *BASE_GROUPS,
        *(ledger(f"Sales @{r}%", "Sales Accounts") for r in (5, 12, 18, 28)),
        *(ledger(f"Interstate Sales @{r}%", "Sales Accounts") for r in (5, 18)),
        ledger("Sales Exempt", "Sales Accounts"),
        *(duty(f"Output CGST @{h}%", "CGST") for h in ("2.5", "6", "9", "14")),
        *(duty(f"Input CGST @{h}%", "CGST") for h in ("2.5", "9")),
        duty("Output IGST @18%", "IGST"),
        duty("Input IGST", "IGST"),
    ]
    m = suggest(read_masters(export(msgs))).ledger_mapping
    assert m["sales_ledger"] == "Sales @{rate}%"
    assert m["sales_ledger_interstate"] == "Interstate Sales @{rate}%"
    assert m["sales_ledger_exempt"] == "Sales Exempt"
    assert m["output_cgst"] == "Output CGST @{half}%" and m["input_cgst"] == "Input CGST @{half}%"
    assert m["output_igst"] == "Output IGST @{rate}%" and m["input_igst"] == "Input IGST"
    LedgerMapping.model_validate(m)


def test_irregular_rate_names_become_overrides() -> None:
    msgs = [*BASE_GROUPS, ledger("Local Sales 5%", "Sales Accounts"), ledger("GST Sales @18 %", "Sales Accounts")]
    m = suggest(read_masters(export(msgs))).ledger_mapping
    assert "sales_ledger" not in m
    assert m["overrides"] == {"sales:5": "Local Sales 5%", "sales:18": "GST Sales @18 %"}
    # no interstate ledger at all: the local names serve interstate sales too
    assert m["sales_ledger_interstate"] is None


def test_ambiguity_is_left_to_the_reviewer() -> None:
    msgs = [
        *BASE_GROUPS,
        ledger("Sales - Retail", "Sales Accounts"),
        ledger("Sales - Wholesale", "Sales Accounts"),
        ledger("Round Off", "Indirect Expenses"),
        ledger("Rounding Difference", "Indirect Incomes"),
        voucher_type("Sales", "Sales", active=False),
        voucher_type("Tax Invoice A", "Sales"),
        voucher_type("Tax Invoice B", "Sales"),
    ]
    s = suggest(read_masters(export(msgs)))
    assert "sales_ledger" not in s.ledger_mapping and "round_off_ledger" not in s.ledger_mapping
    assert "voucher_type_names" not in s.ledger_mapping
    # what the file cannot decide is asked, with nothing chosen beforehand
    asked = {q.id: q for q in s.questions}
    vt = asked["voucher_type:sales"]
    assert vt.default is None and [o.label for o in vt.options] == ["Tax Invoice A", "Tax Invoice B"]
    assert vt.options[1].apply == {"voucher_type_names": {"sales": "Tax Invoice B"}}
    assert asked["ledger:round_off"].default is None
    led = asked["ledger:sales"]
    assert led.default is None and [o.label for o in led.options] == ["Sales - Retail", "Sales - Wholesale"]
    for o in led.options:  # each answer is a valid ledger setting as it stands
        LedgerMapping.model_validate(o.apply)


def test_names_with_braces_never_become_templates() -> None:
    msgs = [*BASE_GROUPS, ledger("Sales {main}", "Sales Accounts")]
    m = suggest(read_masters(export(msgs))).ledger_mapping
    assert "sales_ledger" not in m and m["overrides"]["sales"] == "Sales {main}"


@pytest.mark.parametrize(
    ("raw", "code"),
    [
        (b"", "empty"),
        (b"<ENVELOPE><BODY/></ENVELOPE>", "xml_export"),
        (b"{not json", "not_json"),
        (b'{"something": []}', "not_masters"),
        (b"\xff\xfe\x00\xd8", "not_text"),  # a lone surrogate in UTF-16
        (b"[" * 100_000 + b"]" * 100_000, "not_masters"),  # deep nesting is not followed
    ],
)
def test_bad_files_are_refused_with_a_reason(raw: bytes, code: str) -> None:
    with pytest.raises(TallyMastersError) as e:
        read_masters(raw)
    assert e.value.code in (code, "not_json")


def test_untrusted_names_are_bounded() -> None:
    msgs = [*BASE_GROUPS, ledger("x" * 300, "Sales Accounts"), ledger("bad\x00name", "Sales Accounts"), "junk"]
    m = read_masters(export(msgs))  # type: ignore[list-item]
    assert m.ledgers == [] and m.skipped == 3


def test_missing_masters_compares_without_case() -> None:
    known = master_names(read_masters(export(demo_company())))
    required = {"Ledger": ["cgst", "Sales Account - Local GST", "Freight Charges"], "Unit": ["Nos"], "Stock item": []}
    assert missing_masters(required, known) == {"Ledger": ["Freight Charges"]}


# ------------------------------------------------------------------------------------------ several files
def _parts() -> dict[str, list[dict[str, Any]]]:
    """demo_company split the way TallyPrime exports the parts: voucher types and currencies are in every part."""
    every = [*[voucher_type(n, n) for n in ("Sales", "Purchase", "Credit Note", "Debit Note")]]
    every.append({"metadata": {"type": "Currency", "name": "INR"}})
    full = demo_company()
    accounting = [m for m in full if m["metadata"]["type"] in ("Group", "Ledger")]
    inventory = [m for m in full if m["metadata"]["type"] in ("Unit", "Stock Item")]
    statutory = [{"metadata": {"type": "IncomeTaxClassification", "name": "Allowance For Transport Employee"}}]
    payroll = [group("Indirect Expenses"), {"metadata": {"type": "Unit", "name": "Days"}}]
    return {
        "accounting": accounting + every,
        "inventory": inventory + every,
        "statutory": statutory,
        "payroll": payroll + every,
    }


def test_the_parts_of_a_masters_export_are_read_as_one() -> None:
    parts = _parts()
    m = read_masters(*(export(p) for p in parts.values()))
    assert [s.label for s in m.sources] == [
        "Accounting Masters",
        "Inventory Masters",
        "Statutory Masters",
        "Payroll Masters",
    ]
    assert len(m.voucher_types) == 4 and m.repeated == 2 * 5  # the 4 voucher types and INR, in three files
    assert {u.name for u in m.units} == {"Nos", "Days"} and [i.name for i in m.stock_items] == ["Smartphone X1"]
    whole = suggest(read_masters(export(demo_company())))
    s = suggest(m)
    # the ledger settings are the same as from All Masters (plus the payroll part's unit); the GST registration
    # (TaxUnit) is not in the parts
    assert s.ledger_mapping.pop("unit_aliases")["DAYS"] == "Days"
    assert s.ledger_mapping == {k: v for k, v in whole.ledger_mapping.items() if k != "unit_aliases"}
    assert s.gstins == [] and any("All Masters" in n for n in s.notes)
    assert s.counts["files"] == 4 and s.counts["ledgers"] == whole.counts["ledgers"]


def test_a_master_in_two_files_is_taken_once_without_case() -> None:
    a = export([*BASE_GROUPS, ledger("Round Off", "Indirect Expenses")])
    b = export([ledger("ROUND OFF", "Indirect Expenses"), ledger("Freight", "Indirect Expenses")])
    m = read_masters(a, b)
    assert [led.name for led in m.ledgers] == ["Round Off", "Freight"] and m.repeated == 1


def test_all_masters_is_labelled_and_missing_parts_are_noted() -> None:
    m = read_masters(export([*demo_company(), {"metadata": {"type": "IncomeTaxSlab", "name": "Slab 1"}}]))
    assert m.sources[0].label == "All Masters"
    only_stock = suggest(read_masters(export(_parts()["inventory"])))
    assert any("Accounting Masters" in n for n in only_stock.notes)
    no_stock = suggest(read_masters(export(_parts()["accounting"])))
    assert any("Inventory Masters" in n for n in no_stock.notes)


def test_a_bad_file_among_several_is_named() -> None:
    with pytest.raises(TallyMastersError) as e:
        read_masters(export(demo_company()), b"<ENVELOPE/>", names=["Master.json", "Day Book.xml"])
    assert e.value.code == "xml_export" and str(e.value).startswith("Day Book.xml: ")


def test_a_transactions_export_is_not_taken_for_masters() -> None:
    vouchers = [{"metadata": {"type": "Voucher", "name": ""}, "vouchernumber": "1"}]
    with pytest.raises(TallyMastersError) as e:
        read_masters(export(vouchers))
    assert e.value.code == "transactions_export"


def test_file_count_is_bounded() -> None:
    with pytest.raises(TallyMastersError) as e:
        read_masters(*[export(BASE_GROUPS)] * 11)
    assert e.value.code == "too_many_files"


def test_each_file_says_what_it_added() -> None:
    parts = _parts()
    m = read_masters(*(export(p) for p in parts.values()))
    acc, inv, stat, pay = m.sources
    assert acc.used == len(parts["accounting"]) - 1  # all but the currency, which no invoice uses
    assert inv.used == 2 and inv.repeated == 5  # Nos and the stock item; voucher types and INR came before
    assert stat.used == 0 and stat.repeated == 0 and stat.masters == 1  # income-tax masters: read, not used
    assert pay.used == 2 and pay.repeated == 5  # the group and the unit "Days" are new


def _gst(rate: str | None = None, *, src: str = "Specify Details Here", taxability: str = "Taxable") -> list[dict]:  # type: ignore[type-arg]
    """``gstdetails`` as TallyPrime exports it on a stock item or stock group (rates with a leading space)."""
    heads = [("CGST", None), ("SGST/UTGST", None), ("IGST", rate)]
    details: list[dict[str, Any]] = []
    for head, r in heads:
        d: dict[str, Any] = {"gstratedutyhead": head, "gstratevaluationtype": "Based on Value"}
        if r is not None:
            d["gstrate"] = f" {r}"
        details.append(d)
    entry: dict[str, Any] = {"applicablefrom": "20260401", "srcofgstdetails": src, "taxability": taxability}
    if src != "Specify Details Here":
        del entry["taxability"]
    entry["statewisedetails"] = [{"statename": "\x04 Any", "ratedetails": details}]
    return [entry]


def stock_group(name: str, parent: str | None = None, **extra: Any) -> dict[str, Any]:
    m: dict[str, Any] = {"metadata": {"type": "Stock Group", "name": name}, **extra}
    if parent:
        m["parent"] = parent
    return m


def stock_item(name: str, parent: str, **extra: Any) -> dict[str, Any]:
    return {"metadata": {"type": "Stock Item", "name": name}, "parent": parent, "baseunits": "Nos", **extra}


AS_PER_GROUP = "As per Company/Stock Group"


def _stock() -> list[dict[str, Any]]:
    return [
        stock_group("Electronics", gstdetails=_gst("18"), hsndetails=[{"hsncode": "8517"}]),
        stock_group("Phones", "Electronics", gstdetails=_gst(src=AS_PER_GROUP)),
        stock_group("Books", gstdetails=_gst(taxability="Exempt")),
        stock_item("Phone A", "Phones", gstdetails=_gst(src=AS_PER_GROUP)),
        stock_item("Charger", "Electronics", gstdetails=None),  # no details at all: the group decides
        stock_item("Battery", "Electronics", gstdetails=_gst("28"), hsndetails=[{"hsncode": "8507"}]),
        stock_item("Cable", "Electronics", gstdetails=_gst(src="As per GST Classification")),
        stock_item("Novel", "Books", gstdetails=_gst(src=AS_PER_GROUP)),
        stock_item("Odd Phone", "Phones", gstdetails=_gst("12"), hsndetails=[{"hsncode": "8517"}]),
    ]


def test_a_stock_item_takes_the_gst_rate_of_its_stock_group() -> None:
    m = read_masters(export(_stock()))
    rate = {i.name: i.rate for i in m.stock_items}
    assert rate == {
        "Phone A": Decimal(18),  # from Phones, which takes it from Electronics
        "Charger": Decimal(18),
        "Battery": Decimal(28),  # its own rate wins
        "Cable": None,  # a GST classification decides; its format is not read, so no rate is borrowed
        "Novel": Decimal(0),  # exempt
        "Odd Phone": Decimal(12),
    }
    assert {i.name: i.hsn for i in m.stock_items}["Phone A"] == "8517"
    rates = gst_rates(m)
    assert rates["items"]["phone a"] == "18" and "cable" not in rates["items"]
    # 8517 is on items at 18% and 12%: an HSN that does not decide the rate is left out
    assert rates["hsn"] == {"8507": "28"}
    assert suggest(m).counts["stock_item_rates"] == 5


def _invoice(*lines: tuple[str, str | None, str]) -> ExtractedInvoice:
    inv = ExtractedInvoice()
    for n, (desc, hsn, rate) in enumerate(lines, 1):
        it = LineItem(index=n)
        it.description = Field.found(desc, desc, Method.PDF_TEXT)
        if hsn:
            it.hsn_sac = Field.found(hsn, hsn, Method.PDF_TEXT)
        it.gst_rate = Field.found(Decimal(rate), rate, Method.PDF_TEXT)
        inv.items.append(it)
    return inv


def test_a_line_whose_gst_rate_differs_from_tally_is_flagged_not_changed() -> None:
    rates = gst_rates(read_masters(export(_stock())))
    inv = _invoice(
        ("PHONE  A", None, "12"),  # Tally: 18%
        ("Charger", None, "18"),  # agrees
        ("Li-ion cell", "8507", "18"),  # by HSN: Tally 28%
        ("Cable", None, "5"),  # no rate in Tally: not checked
        ("Mystery", "8517", "5"),  # HSN with two rates in Tally: not checked
        ("Ph-A 64GB", None, "12"),  # mapped to the stock item "Phone A" in the ledger settings
    )
    inv.items[2].removed = False
    issues = rate_mismatches(inv, rates, {"Ph-A 64GB": "Phone A"})
    assert [(i.code, i.severity, i.fields, i.expected, i.actual) for i in issues] == [
        ("tally_rate_mismatch", "warning", ["items.0.gst_rate"], "18", "12"),
        ("tally_rate_mismatch", "warning", ["items.2.gst_rate"], "28", "18"),
        ("tally_rate_mismatch", "warning", ["items.5.gst_rate"], "18", "12"),
    ]
    assert "Tally has 18% for the stock item “PHONE  A”" in issues[0].message
    assert inv.items[0].gst_rate.effective == Decimal(12)  # the invoice's value is kept
    inv.items[0].removed = True
    assert len(rate_mismatches(inv, rates, {"Ph-A 64GB": "Phone A"})) == 2
    assert rate_mismatches(inv, {}) == [] and rate_mismatches(inv, {"items": "x"}) == []


def _classification(name: str, rate: str, code: str) -> dict[str, Any]:
    return {
        "metadata": {"type": "GSTClassification", "name": name},
        "gstdetails": _gst(rate),
        "hsndetails": [{"applicablefrom": "20260401", "hsncode": code, "srcofhsndetails": "Specify Details Here"}],
    }


def _uses(cls: str) -> dict[str, Any]:
    """``gstdetails``/``hsndetails`` of a master that takes its rate and HSN/SAC from a GST classification."""
    return {
        "gstdetails": [
            {"applicablefrom": "20260401", "hsnmastername": cls, "srcofgstdetails": "Use GST Classification"}
        ],
        "hsndetails": [
            {"applicablefrom": "20260401", "hsnclassificationname": cls, "srcofhsndetails": "Use GST Classification"}
        ],
    }


def _services() -> list[dict[str, Any]]:
    fees, phones = "Audit Services - SAC 998221 @18%", "Mobile Phones - HSN 8517 @18%"
    tds = "Fees for Professional Services"
    return [
        *demo_company(),
        group("Indirect Expenses"),
        group("Sales Accounts", reserved="Sales Accounts"),
        _classification(fees, "18", "998221"),
        _classification(phones, "18", "8517"),
        stock_group("Electronics", gstdetails=_gst("28")),  # the item's classification wins over its group
        stock_item("Phone B", "Electronics", **_uses(phones)),
        ledger(
            "Professional Fees",
            "Indirect Expenses",
            istdsapplicable=True,
            **_uses(fees),
            tdscategorydetails=[{"categorydate": "20260401", "categoryname": tds}],
        ),
        ledger(
            "Courier",
            "Indirect Expenses",
            gstdetails=_gst("18"),
            hsndetails=[{"hsncode": "996812", "srcofhsndetails": "Specify Details Here"}],
        ),
        ledger("TDS Payable - Fees", "Duties & Taxes", taxtype="TDS", tdsratename=tds),
        {
            "metadata": {"type": "TDS Rate", "name": tds},
            "categorydetails": [
                {
                    "applicablefrom": "20260401",
                    "tdsratesection": "393(1)",
                    "rateoftax": " 10",
                    "otherrate": " 10",
                    "nopanrateoftax": " 20",
                    "exemptionlimit": "50000.00",
                }
            ],
        },
        ledger(
            "Sharma & Co (CA)",
            "Sundry Creditors",
            istdsapplicable=True,
            tdsdeducteetype="Firm - Resident",
            incometaxnumber="AAFFS1234K",
        ),
        ledger("Export Sales - Under LUT", "Sales Accounts"),
        ledger("Dubai Gadgets LLC", "Sundry Debtors", currencyname="$"),
    ]


def test_gst_classifications_tds_exports_and_foreign_parties_are_read() -> None:
    m = read_masters(export(_services()))
    assert {i.name: i.rate for i in m.stock_items}["Phone B"] == Decimal(18)
    fees = next(led for led in m.ledgers if led.name == "Professional Fees")
    assert (fees.rate, fees.hsn) == (Decimal(18), "998221")
    s = suggest(m)
    mp = s.ledger_mapping
    assert mp["sales_ledger"] == "Sales Account - Local GST"  # the export ledger is kept apart
    assert mp["sales_ledger_export"] == "Export Sales - Under LUT"
    assert mp["purchase_ledger_by_sac"] == {"996812": "Courier", "998221": "Professional Fees"}
    assert mp["deduct_tds"] is True
    assert mp["tds_natures"]["Fees for Professional Services"] == {
        "ledger": "TDS Payable - Fees",
        "section": "393(1)",
        "rate": "10",
        "other_rate": "10",
        "no_pan_rate": "20",
        "limit": "50000.00",
    }
    assert mp["tds_nature_by_ledger"] == {"Professional Fees": "Fees for Professional Services"}
    assert mp["tds_parties"] == {"Sharma & Co (CA)": {"deductee": "Firm - Resident", "has_pan": True}}
    assert mp["foreign_currency_ledgers"] == {"Dubai Gadgets LLC": "$"}
    LedgerMapping.model_validate(mp)  # the suggestion is a valid ledger setting as it stands
    rates = gst_rates(m)
    assert rates["items"]["phone b"] == "18" and rates["hsn"]["998221"] == "18"
    assert s.counts["gst_classifications"] == 2 and s.counts["tds_natures"] == 1


# ------------------------------------------------------------------------------------------ godowns and numbering
def godown(name: str) -> dict[str, Any]:
    return {"metadata": {"type": "Godown", "name": name, "reservedname": ""}, "hasnostock": False}


def numbered(name: str, method: str) -> dict[str, Any]:
    vt = voucher_type(name, name)
    vt["vouchernumberseries"] = [{"name": "Default", "numberingmethod": method, "isdefault": False}]
    return vt


def test_godowns_and_automatic_numbering_are_read() -> None:
    msgs = [m for m in demo_company() if m.get("metadata", {}).get("type") != "Voucher Type"]
    msgs += [godown("Andheri Showroom"), godown("Main Location"), godown("Bhiwandi Warehouse")]
    msgs += [numbered("Sales", "Automatic"), numbered("Purchase", "Manual")]
    m = read_masters(export(msgs))
    assert m.godowns == ["Andheri Showroom", "Main Location", "Bhiwandi Warehouse"]
    assert [(v.name, v.numbering) for v in m.voucher_types] == [("Sales", "Automatic"), ("Purchase", "Manual")]
    s = suggest(m)
    assert "godown" not in s.ledger_mapping  # the default: Tally's primary godown
    assert LedgerMapping.model_validate(s.ledger_mapping).godown == "Main Location"
    (q,) = [q for q in s.questions if q.id == "godown"]
    assert [o.label for o in q.options] == ["Main Location", "Andheri Showroom", "Bhiwandi Warehouse"]
    assert q.default == 0
    assert any("“Sales”" in n and "automatically" in n for n in s.notes)
    assert not any("“Purchase”" in n and "automatically" in n for n in s.notes)
    assert master_names(m)["Godown"] == ["Andheri Showroom", "Bhiwandi Warehouse", "Main Location"]
    LedgerMapping.model_validate(s.ledger_mapping)


def test_a_renamed_primary_godown_is_followed() -> None:
    main = suggest(read_masters(export([*demo_company(), godown("Main Location")])))
    assert "godown" not in main.ledger_mapping  # Main Location, the default
    shop = suggest(read_masters(export([*demo_company(), godown("Shop")])))
    assert shop.ledger_mapping["godown"] == "Shop"  # the only godown, renamed
    two = suggest(read_masters(export([*demo_company(), godown("Shop"), godown("Store")])))
    (q,) = [q for q in two.questions if q.id == "godown"]
    assert "godown" not in two.ledger_mapping and q.default is None


def test_batch_wise_items_are_named() -> None:
    msgs = demo_company()
    for m in msgs:
        if m.get("metadata", {}).get("name") == "Smartphone X1":
            m["isbatchwiseon"] = True
    s = suggest(read_masters(export(msgs)))
    assert s.ledger_mapping["batch_items"] == ["Smartphone X1"] and any("kept in batches" in n for n in s.notes)
    LedgerMapping.model_validate(s.ledger_mapping)


def test_godowns_are_checked_only_for_companies_read_with_them() -> None:
    required = {"Godown": ["Main Location"], "Unit": ["Nos"]}
    assert missing_masters(required, {"Unit": ["Nos"]}) == {}  # masters read before godowns were kept
    assert missing_masters(required, {"Unit": ["Nos"], "Godown": ["Shop"]}) == {"Godown": ["Main Location"]}


def test_a_company_with_stock_items_is_taken_to_use_them_until_its_bills_say_otherwise() -> None:
    s = suggest(read_masters(export(demo_company())))
    (q,) = [q for q in s.questions if q.id == "stock"]
    assert q.default == 0 and q.options[0].apply == {"use_inventory": True}
