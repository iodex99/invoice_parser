"""Reading a TallyPrime masters export (synthetic: built here in Tally's JSON shape, never a client's file)."""

from __future__ import annotations

import codecs
import json
from typing import Any

import pytest
from invoice_engine.gstin import checksum_char
from tally_templates.masters import (
    TallyMastersError,
    master_names,
    missing_masters,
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
        party("Shree Ganesh Mobiles - Pune", "Debtors - Mumbai", PARTY_A, mailing="Shree Ganesh Mobiles"),
        party("Northstar Computers - Delhi", "Sundry Creditors", PARTY_B, in_reg_details=True),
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
    assert links == {PARTY_A: "Shree Ganesh Mobiles - Pune", PARTY_B: "Northstar Computers - Delhi"}
    assert SHARED not in links and any("more than one ledger" in n for n in s.notes)
    assert s.ledger_mapping["party_ledger_by_name"] == {"Shree Ganesh Mobiles": "Shree Ganesh Mobiles - Pune"}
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
    text = " ".join(s.notes)
    assert "Several local sales ledgers" in text and "round-off" in text and "Sales voucher types" in text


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
