"""What the app remembers about a company: choices made on purpose, names that change in Tally, months not read."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Any

import pytest

pytest.importorskip("local_api")

from local_api.company_memory import (
    BY_NAME,
    LEDGER_FIELDS,
    ONE_VALUE,
    chosen_on,
    coverage,
    decide,
    keep_decisions,
    note_hand_changes,
    party_history,
    rename_decided,
    rename_mapping,
    undecide,
    unusual_total,
)
from local_api.db import Company, TallyBill
from tally_templates.masters import Choice, Question, Suggestion
from tally_templates.vouchers import LedgerMapping


def usual(**kw: Any) -> dict[str, Any]:
    return {**LedgerMapping().model_dump(mode="json"), **kw}


def test_every_ledger_setting_is_known_here() -> None:
    """A new setting must be sorted into what is one value, what is kept by name, and what is a fact from Tally."""
    facts = {"tds_natures", "tds_parties", "foreign_currency_ledgers", "batch_items", "narration_template"}
    assert set(ONE_VALUE) | set(BY_NAME) | facts == set(LedgerMapping.model_fields)
    assert {"sales_ledger", "sales_ledger_export", "input_cgst", "round_off_ledger"} <= set(LEDGER_FIELDS)


def test_a_setting_changed_by_hand_is_a_choice_and_one_from_tally_is_not() -> None:
    c = Company(name="X")
    before = usual(use_inventory=False, purchase_ledger_by_party={"A": "Rent", "B": "Fees"})
    after = usual(use_inventory=True, godown="Shop", purchase_ledger_by_party={"A": "Repairs", "C": "Freight"})
    read = {"godown": "Shop", "purchase_ledger_by_party": {"C": "Freight"}}
    note_hand_changes(c, before, after, read)
    assert c.decided is not None and set(c.decided) == {"use_inventory", "purchase_ledger_by_party"}
    assert set(c.decided["purchase_ledger_by_party"]) == {"A", "B"}  # B was taken out on purpose
    # following the files again ends the choice
    note_hand_changes(c, after, usual(**{**after, "use_inventory": False}), {"use_inventory": False})
    assert chosen_on(c.decided, "use_inventory") is None
    assert chosen_on(c.decided, "purchase_ledger_by_party", " a ") is not None  # names as Tally compares them


def test_a_choice_can_be_forgotten() -> None:
    c = Company(name="X")
    decide(c, "godown")
    decide(c, "voucher_type_names", "purchase")
    assert undecide(c, "voucher_type_names", "purchase") and not undecide(c, "voucher_type_names", "sales")
    assert undecide(c, "godown") and c.decided is None


def test_a_ledger_chosen_by_hand_stands_and_new_rates_do_not_go_around_it() -> None:
    sug = Suggestion(
        ledger_mapping={"sales_ledger": "Sales A", "overrides": {"sales:18": "Sales 18", "purchase:18": "Purchase 18"}}
    )
    keep_decisions(
        sug, usual(sales_ledger="Sales B"), {"sales_ledger": "2026-12-01"}, {"Ledger": ["Sales A", "Sales B"]}
    )
    assert sug.ledger_mapping == {"overrides": {"purchase:18": "Purchase 18"}}
    assert len(sug.notes) == 1 and "“Sales B”" in sug.notes[0] and "“Sales A”" in sug.notes[0]


def test_a_choice_that_names_something_gone_gives_way() -> None:
    sug = Suggestion(ledger_mapping={"godown": "Shop", "purchase_ledger_by_party": {"A": "Rent"}})
    decided = {"godown": "2026-12-01", "purchase_ledger_by_party": {"A": "2026-12-01"}}
    current = usual(godown="Old Store", purchase_ledger_by_party={"A": "Old Rent"})
    keep_decisions(sug, current, decided, {"Godown": ["Shop"], "Ledger": ["Rent", "A"]})
    assert sug.ledger_mapping == {"godown": "Shop", "purchase_ledger_by_party": {"A": "Rent"}}
    assert all("no longer in Tally" in n for n in sug.notes) and len(sug.notes) == 2


def test_a_question_already_decided_is_not_asked_again() -> None:
    stock = Question(id="stock", text="?", options=[Choice(label="x", apply={"use_inventory": True})])
    tds = Question(id="tds", text="?", options=[Choice(label="x", apply={"deduct_tds": True})])
    nothing = Question(id="n", text="?", options=[Choice(label="x")])
    sug = Suggestion(questions=[stock, tds, nothing])
    keep_decisions(sug, usual(), {"use_inventory": "2026-12-01"})
    assert [q.id for q in sug.questions] == ["tds", "n"]


def test_the_settings_follow_names_changed_in_tally() -> None:
    names = {
        "Ledger": {"Rent": "Office Rent", "A": "A Ltd"},
        "Godown": {"Shop": "Showroom"},
        "Stock item": {"P": "Pipe"},
    }
    m = usual(
        purchase_ledger="Rent",
        godown="Shop",
        purchase_ledger_by_party={"A": "Rent", "B": "*"},
        godown_by_party={"A": "Shop"},
        party_ledger_by_gstin={"G": "A"},
        stock_item_by_description={"pipe 2in": "P"},
        tds_natures={"Rent": {"ledger": "Rent", "rate": "10"}},
        tds_parties={"A": {}},
        batch_items=["P", "Q"],
    )
    out = rename_mapping(m, names)
    assert out["purchase_ledger"] == "Office Rent" and out["godown"] == "Showroom"
    assert out["purchase_ledger_by_party"] == {"A Ltd": "Office Rent", "B": "*"}
    assert out["godown_by_party"] == {"A Ltd": "Showroom"} and out["party_ledger_by_gstin"] == {"G": "A Ltd"}
    assert out["stock_item_by_description"] == {"pipe 2in": "Pipe"} and out["batch_items"] == ["Pipe", "Q"]
    assert out["tds_natures"] == {"Rent": {"ledger": "Office Rent", "rate": "10"}}  # the nature is not a ledger
    assert out["sales_ledger"] == m["sales_ledger"]
    assert rename_decided({"purchase_ledger_by_party": {"A": "d"}, "godown": "d"}, names) == {
        "purchase_ledger_by_party": {"A Ltd": "d"},
        "godown": "d",
    }
    # two ledgers that swap names: each is renamed once
    swap = {"Ledger": {"X": "Y", "Y": "X"}}
    assert rename_mapping({"sales_ledger": "X", "purchase_ledger": "Y"}, swap) == {
        "sales_ledger": "Y",
        "purchase_ledger": "X",
    }


def test_months_that_were_not_read_are_pointed_out() -> None:
    tm = {
        "imported_at": "x",
        "periods": [
            {"date_from": "2026-04-03", "date_to": "2026-06-20"},
            {"date_from": "2026-09-01", "date_to": "2026-10-30"},
        ],
    }
    c = coverage(tm, date(2026, 12, 25))
    assert c["missing_months"] == ["2026-07", "2026-08"] and not c["due"]
    assert (c["date_from"], c["date_to"]) == ("2026-04-03", "2026-10-30")
    assert coverage(tm, date(2027, 4, 1))["due"]
    # a company saved by an older version has one period, that of its last file
    old = {"transactions": {"date_from": "2026-11-01", "date_to": "2026-12-01", "read_at": "x"}}
    assert coverage(old, date(2026, 12, 25))["missing_months"] == []
    assert coverage(None, date(2026, 12, 25))["due"] is False


def bill(amount: str, day: str = "2026-05-01", **habit: Any) -> TallyBill:
    return TallyBill(category="purchase", party="A", date=day, booked_on=day, amount=amount, habit=habit or None)


def test_a_total_far_above_the_partys_bills_is_pointed_out() -> None:
    rows = [bill(a) for a in ("900.00", "1000.00", "1100.00", "950.00", "1180.00")]
    assert unusual_total(rows, Decimal("5900.00")) is None  # five times the largest is still let through
    issue = unusual_total(rows, Decimal("118000.00"))
    assert issue is not None and issue.severity == "warning" and "₹1,18,000" in issue.message
    assert unusual_total(rows[:4], Decimal("118000.00")) is None  # too few bills to know
    assert unusual_total(rows, None) is None


def test_the_partys_past_leaves_out_names_that_are_gone() -> None:
    rows = [
        bill("10.00", "2026-06-02", expense="Rent"),
        bill("30.00", "2026-05-02", expense="Old Rent"),
        bill("20.00", trade=["Purchase"], stock=["Pipe", "Gone"]),
    ]
    h = party_history(rows, {"Ledger": ["Rent", "Purchase"], "Stock item": ["Pipe"]})
    assert h is not None and h["bills"] == 3 and (h["low"], h["high"]) == ("10.00", "30.00")
    assert h["ledgers"] == [{"ledger": "Rent", "bills": 1}, {"ledger": "*", "bills": 1}] and h["items"] == ["Pipe"]
    assert h["last"][0] == {"number": None, "date": "02-06-2026", "amount": "10.00"}
    assert party_history([], {}) is None
