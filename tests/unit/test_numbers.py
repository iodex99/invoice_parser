from decimal import Decimal

import pytest
from invoice_engine.extract import _AMOUNT_WORDS
from invoice_engine.numbers import (
    amount_to_words_indian,
    find_amounts,
    parse_amount,
    parse_amount_in_words,
    parse_percent,
    to_paise,
)


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("1,23,456.78", Decimal("123456.78")),
        ("123,456.78", Decimal("123456.78")),
        ("₹ 1,000.00", Decimal("1000.00")),
        ("Rs. 2,500/-", Decimal("2500")),
        ("INR 99.5", Decimal("99.5")),
        ("(450.00)", Decimal("-450.00")),
        ("-0.28", Decimal("-0.28")),
        ("1,500.00 Cr", Decimal("1500.00")),  # Dr/Cr side is decided by the accounting layer, not the parser
        ("1,500.00 Dr", Decimal("1500.00")),
        ("12,34,567", Decimal("1234567")),
    ],
)
def test_parse_amount(text: str, expected: Decimal) -> None:
    assert parse_amount(text) == expected


@pytest.mark.parametrize("text", ["", "abc", "1,2,3", "12,34,5678.00", None])
def test_parse_amount_rejects_malformed(text: str | None) -> None:
    assert parse_amount(text) is None


def test_amounts_are_decimal_never_float() -> None:
    v = parse_amount("0.10")
    assert isinstance(v, Decimal)
    assert v + parse_amount("0.20") == Decimal("0.30")  # type: ignore[operator]


def test_find_amounts_skips_percentages() -> None:
    vals = [a for a, _, _ in find_amounts("GST 18% on 1,000.00 = 180.00")]
    assert Decimal("18") not in vals
    assert vals == [Decimal("1000.00"), Decimal("180.00")]


def test_parse_percent() -> None:
    assert parse_percent("18%") == Decimal("18")
    assert parse_percent("2.5 %") == Decimal("2.5")


@pytest.mark.parametrize(
    ("words", "value"),
    [
        ("Rupees One Lakh Eighty Six Thousand Eight Hundred Fifty Two Only", Decimal("186852")),
        ("INR Three Crore Twenty Lakh Only", Decimal("32000000")),
        ("Rupees Ten and Fifty Paise Only", Decimal("10.50")),
    ],
)
def test_parse_amount_in_words(words: str, value: Decimal) -> None:
    assert parse_amount_in_words(words) == value


@pytest.mark.parametrize("value", ["1", "99.99", "100000", "186852", "32000000", "1234567.89"])
def test_words_roundtrip(value: str) -> None:
    d = Decimal(value)
    assert parse_amount_in_words(amount_to_words_indian(d)) == d


def test_to_paise_is_integer() -> None:
    assert to_paise(Decimal("1234.56")) == 123456
    assert to_paise(Decimal("0.005")) == 1  # half-up


@pytest.mark.parametrize(
    "line",
    [
        "Amount Chargeable (in words): Six Thousand Only",
        "Amount in words : Six Thousand Only",
        "Total [in words] - Six Thousand Only",
    ],
)
def test_amount_in_words_starts_at_the_words(line: str) -> None:
    m = _AMOUNT_WORDS.search(line)
    assert m and m.group(1) == "Six Thousand Only"
