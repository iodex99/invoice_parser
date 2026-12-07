from datetime import date

import pytest
from invoice_engine import gstin
from invoice_engine.dates import financial_year, financial_year_bounds, find_dates, parse_date


@pytest.mark.parametrize("g", ["27AAPFU0939F1ZV", "29AAGCB7383J1Z4"])
def test_valid_gstins(g: str) -> None:
    chk = gstin.validate(g)
    assert chk.valid
    assert chk.state_code == g[:2]
    assert chk.pan == g[2:12]


def test_checksum_rejects_single_character_change() -> None:
    assert not gstin.validate("27AAPFU0939F1ZW").valid


def test_ocr_repair_only_when_checksum_passes() -> None:
    assert gstin.repair_ocr("O7AAACR5O55K1Z9") == "07AAACR5055K1Z9"
    found = gstin.find_gstins("GSTIN: O7AAACR5O55K1Z9")
    assert found and found[0][0] == "07AAACR5055K1Z9" and found[0][2] is True


def test_gstin_glued_to_label_is_found() -> None:
    assert [g for g, _, _ in gstin.find_gstins("GSTIN/UIN07AAPFD9921R1ZH")] == ["07AAPFD9921R1ZH"]


def test_gstin_inside_digit_run_is_not_found() -> None:
    assert gstin.find_gstins("X127AAPFU0939F1ZV") == []


def test_state_codes_include_merged_ut_and_ladakh() -> None:
    assert gstin.STATE_CODES["26"]
    assert gstin.STATE_CODES["38"]
    assert {"04", "26", "38"} <= gstin.UTGST_STATE_CODES


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Dated: 06-May-2025", date(2025, 5, 6)),
        ("Invoice Date 05/04/2025", date(2025, 4, 5)),  # day first, never month first
        ("2025-10-12", date(2025, 10, 12)),
        ("12.10.25", date(2025, 10, 12)),
        ("12th October 2025", date(2025, 10, 12)),
    ],
)
def test_parse_date_day_first(text: str, expected: date) -> None:
    assert parse_date(text) == expected


def test_impossible_dates_rejected() -> None:
    assert find_dates("31/02/2025") == []


def test_financial_year() -> None:
    assert financial_year(date(2025, 3, 31)) == "2024-25"
    assert financial_year(date(2025, 4, 1)) == "2025-26"
    assert financial_year_bounds("2025-26") == (date(2025, 4, 1), date(2026, 3, 31))
