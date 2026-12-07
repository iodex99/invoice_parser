"""Edge cases for amount, percentage and amount-in-words parsing (synthetic strings only)."""

from decimal import Decimal

import pytest
from invoice_engine.numbers import (
    amount_to_words_indian,
    find_amounts,
    parse_amount,
    parse_amount_in_words,
    parse_percent,
)


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("12,34,567.89", Decimal("1234567.89")),
        ("1,234,567.89", Decimal("1234567.89")),
        ("Rs.1,000", Decimal("1000")),
        ("INR 5,000/-", Decimal("5000")),
        ("₹1,23,456.78/-", Decimal("123456.78")),
        ("-1,234.00", Decimal("-1234.00")),
        ("0.00", Decimal("0.00")),
        ("1,23,45,67,890.00", Decimal("1234567890.00")),  # above 99 crore
        ("1 234.00", Decimal("1234.00")),  # OCR split at a valid group boundary
        ("12 34 567.89", Decimal("1234567.89")),
        ("1, 000.00", Decimal("1000.00")),
        # a Dr/Cr suffix glued to the digits (OCR drops the space)
        ("1,500.00Cr", Decimal("1500.00")),
        ("1,500.00Dr.", Decimal("1500.00")),
        # bracketed negatives combined with a currency sign or a Dr/Cr suffix
        ("₹(500.00)", Decimal("-500.00")),
        ("(500.00) Cr", Decimal("-500.00")),
    ],
)
def test_parse_amount_edge_formats(text: str, expected: Decimal) -> None:
    assert parse_amount(text) == expected


@pytest.mark.parametrize(
    "text",
    [
        "5 10",  # two separate numbers, not one amount
        "1 2 3",
        "18 1,800.00",  # a rate and an amount in one cell
        "2 50",
        "1O0.00",  # OCR letter O: not repaired by the amount parser, so not read at all
        "l00",
        "1.000,00",  # continental format is not used on Indian invoices
        "",
        "Rs.",
    ],
)
def test_parse_amount_never_merges_or_guesses(text: str) -> None:
    assert parse_amount(text) is None


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("IGST 18.00%", []),
        ("Discount 12.5 % on list price", []),
        ("CGST @ 9.00% 900.00", [Decimal("900.00")]),
        ("Rate 18 %", []),
    ],
)
def test_find_amounts_never_returns_part_of_a_percentage(text: str, expected: list[Decimal]) -> None:
    assert [v for v, _, _ in find_amounts(text)] == expected


def test_find_amounts_does_not_split_dotted_dates_into_amounts() -> None:
    assert find_amounts("Dated 18.05.2025") == []


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("118%", Decimal("118")),  # not 18: the leading digit belongs to the number
        ("100%", Decimal("100")),
        ("0.25%", Decimal("0.25")),
        ("@ 18 %", Decimal("18")),
    ],
)
def test_parse_percent_reads_the_whole_number(text: str, expected: Decimal) -> None:
    assert parse_percent(text) == expected


@pytest.mark.parametrize(
    ("words", "value"),
    [
        ("Rupees One Thousand Crore Only", Decimal("10000000000")),
        ("Rupees One Thousand Two Hundred Crore Fifty Lakh Only", Decimal("12005000000")),
        ("Rupees One Lakh Crore Only", Decimal("1000000000000")),
        ("Rupees One Hundred Crore Only", Decimal("1000000000")),
        ("Rupees Two Million Three Hundred Thousand Only", Decimal("2300000")),
        ("Rupees Zero Only", Decimal("0")),
        ("Amount Chargeable (in words): INR Ten Thousand Only", Decimal("10000")),
    ],
)
def test_amount_in_words_large_scales(words: str, value: Decimal) -> None:
    assert parse_amount_in_words(words) == value


@pytest.mark.parametrize("value", ["0", "0.01", "0.50", "99999999.99", "999999999", "10000000000", "123456789012.34"])
def test_words_roundtrip_including_above_99_crore(value: str) -> None:
    d = Decimal(value)
    assert parse_amount_in_words(amount_to_words_indian(d)) == d


def test_amount_to_words_rejects_negative_values_clearly() -> None:
    with pytest.raises(ValueError, match="negative"):
        amount_to_words_indian(Decimal("-5.50"))
