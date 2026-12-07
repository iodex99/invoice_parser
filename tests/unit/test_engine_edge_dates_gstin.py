"""Edge cases for date parsing and GSTIN handling (synthetic values only)."""

from datetime import date

import pytest
from invoice_engine import gstin
from invoice_engine.dates import financial_year, find_dates, parse_date


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("09-12-2025", date(2025, 12, 9)),
        ("9/12/25", date(2025, 12, 9)),
        ("09.12.2025", date(2025, 12, 9)),
        ("09-Dec-2025", date(2025, 12, 9)),
        ("9th December 2025", date(2025, 12, 9)),
        ("Dec 9, 2025", date(2025, 12, 9)),
        ("29-02-2024", date(2024, 2, 29)),
        ("29/02/00", date(2000, 2, 29)),
        ("Ack Date : 2025-11-05 10:22:00", date(2025, 11, 5)),
    ],
)
def test_supported_date_formats(text: str, expected: date) -> None:
    assert parse_date(text) == expected


@pytest.mark.parametrize("text", ["31-04-2025", "29-02-2025", "13/13/2025", "00-01-2025", "Dated 30-Feb-2025"])
def test_impossible_dates_are_not_read(text: str) -> None:
    assert find_dates(text) == []


def test_month_first_is_never_assumed_even_when_day_first_is_impossible() -> None:
    # 5/31/2025 only makes sense month-first; the parser must not silently swap.
    assert find_dates("5/31/2025") == []
    assert parse_date("03/04/2025") == date(2025, 4, 3)


def test_financial_year_boundaries() -> None:
    assert financial_year(date(2026, 3, 31)) == "2025-26"
    assert financial_year(date(2026, 4, 1)) == "2026-27"


def _with_check(first14: str) -> str:
    return first14 + gstin.checksum_char(first14)


@pytest.mark.parametrize("raw", ["27aapfu0939f1zv", "27 AAPFU 0939 F1ZV", "27-AAPFU-0939-F1ZV", " 27AAPFU0939F1ZV "])
def test_validate_normalises_case_and_separators(raw: str) -> None:
    chk = gstin.validate(raw)
    assert chk.valid and chk.gstin == "27AAPFU0939F1ZV" and chk.pan == "AAPFU0939F"


@pytest.mark.parametrize(("state", "valid"), [("00", False), ("38", True), ("97", True), ("99", True), ("96", False)])
def test_state_code_acceptance(state: str, valid: bool) -> None:
    assert gstin.validate(_with_check(f"{state}AAPFU0939F1Z")).valid is valid


def test_lowercase_l_for_one_in_state_code_is_repaired_with_checksum() -> None:
    real = _with_check("19AAPFU0939F1Z")
    found = gstin.find_gstins(f"GSTIN: l{real[1:]}")
    assert found == [(real, 7, True)]


def test_ambiguous_entity_code_is_not_guessed() -> None:
    # 'l' in the entity-code position could be '1' or 'L'; both are legal there, so nothing is repaired.
    assert gstin.find_gstins("27AAPFU0939FlZV") == []


@pytest.mark.parametrize(
    ("name", "code"),
    [
        ("Jammu & Kashmir", "01"),
        ("Andaman & Nicobar Islands", "35"),
        ("Dadra and Nagar Haveli and Daman and Diu, India", "26"),
        ("Andhra Pradesh", "37"),
        ("27 - Maharashtra", "27"),
        ("Pradesh", None),  # part of several state names: not guessed
        ("West Bengal State", "19"),
    ],
)
def test_state_code_for_name(name: str, code: str | None) -> None:
    assert gstin.state_code_for_name(name) == code
