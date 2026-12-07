"""Date parsing for Indian invoices.

Indian invoices use day-first dates. Ambiguous numeric dates (e.g. 03/04/2025) are always read day-first;
month-first is never assumed. Two-digit years map to 2000-2099. Implausible dates are rejected.
"""

from __future__ import annotations

import re
from datetime import date

MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3, "apr": 4, "april": 4,
    "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7, "aug": 8, "august": 8, "sep": 9, "sept": 9,
    "september": 9, "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}  # fmt: skip

_NUMERIC = re.compile(r"(?<!\d)(\d{1,2})\s*[./\-]\s*(\d{1,2})\s*[./\-]\s*(\d{4}|\d{2})(?!\d)")
_ISO = re.compile(r"(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)")
_TEXTUAL = re.compile(
    r"(?<![A-Za-z0-9])(\d{1,2})(?:st|nd|rd|th)?[\s\-./,]*([A-Za-z]{3,9})[\s\-./,']*(\d{4}|\d{2})(?!\d)", re.IGNORECASE
)
_TEXTUAL_MDY = re.compile(
    r"(?<![A-Za-z])([A-Za-z]{3,9})[\s.]+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)", re.IGNORECASE
)

MIN_YEAR = 2000
MAX_YEAR = 2100


def _year(y: str) -> int:
    v = int(y)
    return 2000 + v if len(y) == 2 else v


def _make(y: int, m: int, d: int) -> date | None:
    if not (MIN_YEAR <= y <= MAX_YEAR):
        return None
    try:
        return date(y, m, d)
    except ValueError:
        return None


def find_dates(text: str) -> list[tuple[date, int, int, str]]:
    """Return (date, start, end, raw) for every plausible date in the text, in order of appearance."""
    out: list[tuple[date, int, int, str]] = []
    for m in _ISO.finditer(text):
        d = _make(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if d:
            out.append((d, m.start(), m.end(), m.group(0)))
    for m in _NUMERIC.finditer(text):
        if any(s <= m.start() < e for _, s, e, _ in out):
            continue
        d = _make(_year(m.group(3)), int(m.group(2)), int(m.group(1)))  # day-first
        if d:
            out.append((d, m.start(), m.end(), m.group(0)))
    for m in _TEXTUAL.finditer(text):
        mon = MONTHS.get(m.group(2).lower())
        if mon is None:
            continue
        d = _make(_year(m.group(3)), mon, int(m.group(1)))
        if d:
            out.append((d, m.start(), m.end(), m.group(0)))
    for m in _TEXTUAL_MDY.finditer(text):
        mon = MONTHS.get(m.group(1).lower())
        if mon is None or any(s <= m.start() < e for _, s, e, _ in out):
            continue
        d = _make(int(m.group(3)), mon, int(m.group(2)))
        if d:
            out.append((d, m.start(), m.end(), m.group(0)))
    out.sort(key=lambda t: t[1])
    return out


def parse_date(text: str | None) -> date | None:
    if not text:
        return None
    found = find_dates(text)
    return found[0][0] if found else None


def financial_year(d: date) -> str:
    """Indian financial year label, April–March, e.g. 2025-26."""
    start = d.year if d.month >= 4 else d.year - 1
    return f"{start}-{str(start + 1)[-2:]}"


def financial_year_bounds(label: str) -> tuple[date, date]:
    start = int(label[:4])
    return date(start, 4, 1), date(start + 1, 3, 31)
