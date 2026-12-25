"""What the app remembers about a company: choices made on purpose, names that change in Tally, months not read."""

from __future__ import annotations

import json
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("local_api")

from local_api.company_memory import (
    BY_NAME,
    LEDGER_FIELDS,
    ONE_VALUE,
    as_applied,
    chosen_on,
    combined,
    coverage,
    decide,
    keep_decisions,
    keep_replaced,
    note_hand_changes,
    party_history,
    rename_decided,
    rename_mapping,
    say_usual_ways,
    tds_way,
    tell_changes,
    undecide,
    unusual_total,
)
from local_api.db import Company, TallyBill
from tally_templates.masters import Choice, Question, Suggestion
from tally_templates.transactions import Change, Learned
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
    assert "“Sales B”" in sug.notes[0] and "“Sales A”" in sug.notes[0]
    assert not any("Follow Tally" in n for n in sug.notes)  # there is no such button for a sales ledger
    # also when the files have ledgers for some rates and nothing for the rest
    sug = Suggestion(ledger_mapping={"overrides": {"sales:5": "Sales 5", "sales:18": "Sales 18"}})
    keep_decisions(sug, usual(sales_ledger="Sales B"), {"sales_ledger": "2026-12-01"}, {"Ledger": ["Sales B"]})
    assert sug.ledger_mapping == {} and len(sug.notes) == 1 and "every GST rate" in sug.notes[0]


def test_what_a_reading_changes_is_told_as_it_will_be() -> None:
    def change(key: str, name: str | None, was: Any, now: Any, followed: bool) -> Change:
        return Change(key=key, name=name, was=was, now=now, since="2026-05-01", bills=6, followed=followed)

    current = usual(sales_ledger="Sales A", purchase_ledger_by_party={"P": "Rent", "Q": "Rent"}, use_inventory=True)
    learned = Learned(
        by_supplier={"P": {"*": 6}},
        changes=[
            change("use_inventory", None, True, False, False),
            change("purchase_ledger_by_party", "P", "Rent", "*", True),
        ],
    )
    sug = Suggestion(ledger_mapping={"sales_ledger": "Sales B"})
    say_usual_ways(sug, current, learned)
    assert sug.ledger_mapping["purchase_ledger_by_party"] == {"P": "*"}  # a suggestion cannot take a rule out
    tell_changes(sug, current, learned)
    after = combined(current, sug.ledger_mapping)
    assert after["purchase_ledger_by_party"] == {"P": "*", "Q": "Rent"} and after["use_inventory"] is True
    stock, supplier, sales = sug.notes
    assert "The setting is not changed" in stock and "The new way is used" in supplier
    assert sales == "Changed by these files: sales ledger: “Sales B”. Before: sales ledger: “Sales A”."
    # a choice made here stands, and nothing says otherwise
    sug = Suggestion()
    say_usual_ways(sug, current, learned)
    keep_decisions(sug, current, {"purchase_ledger_by_party": {"P": "2026-12-01"}})
    tell_changes(sug, current, learned)
    assert sug.ledger_mapping == {} and not any("The new way is used" in n for n in sug.notes)


def test_bills_to_come_go_to_the_new_years_ledger() -> None:
    names = {"Ledger": {"Purchase 2025-26": "Purchase"}}
    said = {"purchase_ledger": "Purchase 2025-26", "sales_ledger": "Sales"}
    sug = Suggestion(ledger_mapping=dict(said))
    keep_replaced(sug, usual(purchase_ledger="Purchase"), names)
    assert sug.ledger_mapping == {"purchase_ledger": "Purchase", "sales_ledger": "Sales"}
    sug = Suggestion(ledger_mapping=dict(said))
    keep_replaced(sug, usual(purchase_ledger="Purchase 2025-26"), names)  # put there since, by a person
    assert sug.ledger_mapping == said


def test_both_copies_of_the_rules_agree() -> None:
    """The company form has its own copy (lib/tally.ts); its tests read the same file."""
    rules = json.loads((Path(__file__).parents[1] / "fixtures" / "settings_rules.json").read_text(encoding="utf-8"))
    assert rename_mapping(rules["before"], rules["renamed"]) == rules["after_renames"]
    assert combined(rules["before"], rules["suggested"]) == rules["after_suggestion"]
    current, reading = rules["reading"]["current"], Suggestion.model_validate(rules["reading"])
    assert as_applied(current, reading, keep_answers=True) == rules["after_reading"]
    assert as_applied(current, reading, keep_answers=False) == rules["after_first_reading"]


def test_one_bill_with_tds_shows_it_is_on_the_bill() -> None:
    assert tds_way(Learned(tds_on_bill=1, tds_not_on_bill=60)) is True
    assert tds_way(Learned(tds_not_on_bill=3)) is False and tds_way(Learned(tds_not_on_bill=2)) is None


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
