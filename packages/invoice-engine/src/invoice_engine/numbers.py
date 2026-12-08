"""Exact parsing of monetary amounts and quantities as printed on Indian invoices.

Handles Indian grouping (``1,00,000.00``), international grouping (``100,000.00``), currency prefixes
(``₹``, ``Rs.``, ``INR``), trailing ``Dr``/``Cr``, minus signs, parenthesised negatives and amounts in words
("Rupees One Lakh Twenty Thousand and Fifty Paise Only"). Everything returns :class:`decimal.Decimal`.
"""

from __future__ import annotations

import re
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

PAISA = Decimal("0.01")

_CURRENCY = re.compile(r"(?i)(₹|rs\.?|inr|rupees?|`)\s*")
_SPACES = re.compile(r"[\s   ]+")
# A number token: optional sign/parenthesis, digits with optional comma grouping, optional decimals.
NUMBER_TOKEN = re.compile(
    r"""
    (?<![\w.])                     # not glued to a word or another number
    (?<!\d[;:,])                   # nor the tail of a longer one ("200.00" of ".4,200.00", "214.00" of "91;214.00")
    (?P<open>\()?
    (?P<sign>[-−–])?\s*
    (?:₹|Rs\.?|INR)?\s*
    (?P<num>\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)
    (?![.,;:]\d)                   # never a cut-off prefix of a longer number ("18" of "18.00%", "91" of "91;214.00")
    (?P<close>\))?
    (?:\s*(?P<drcr>Dr|Cr)\b)?
    (?!\w)
    (?!\s*%)                       # percentages are rates, not amounts
    """,
    re.VERBOSE | re.IGNORECASE,
)


def to_paise(value: Decimal) -> int:
    return int((value * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def money(value: Decimal) -> Decimal:
    return value.quantize(PAISA, rounding=ROUND_HALF_UP)


def _valid_grouping(num: str) -> bool:
    """Accept Indian (x,xx,xx,xxx) or international (x,xxx,xxx) digit grouping only."""
    integer = num.split(".")[0]
    if "," not in integer:
        return True
    groups = integer.split(",")
    if not (1 <= len(groups[0]) <= 3):
        return False
    tail = groups[1:]
    if all(len(g) == 3 for g in tail):
        return True  # international
    # Indian: last group 3 digits, the others 2 digits
    return len(tail[-1]) == 3 and all(len(g) == 2 for g in tail[:-1])


def parse_amount(text: str | None, *, allow_negative: bool = True) -> Decimal | None:
    """Parse one amount from ``text``. Returns ``None`` when no unambiguous amount is present."""
    if text is None:
        return None
    s = _SPACES.sub(" ", str(text)).strip()
    if not s:
        return None
    s = s.replace("−", "-").replace("–", "-").replace("/-", "").strip()
    s = re.sub(r"(?i)\bonly\b", "", s).strip()
    m_drcr = re.search(r"(?i)(?<![a-z])(dr|cr)\.?$", s)  # also when OCR glues it to the digits: "1,500.00Cr"
    if m_drcr:
        s = s[: m_drcr.start()].strip()
    s = _CURRENCY.sub("", s).strip()
    negative = False
    if s.startswith("(") and s.endswith(")"):
        negative, s = True, s[1:-1].strip()
    if s.startswith("-"):
        negative, s = True, s[1:].strip()
    if s.endswith("-") and re.fullmatch(r"[\d,]+(\.\d+)?-", s):
        negative, s = True, s[:-1]
    s = re.sub(r"\s*([,.])\s*", r"\1", s)  # OCR spaces around separators: "1, 000.00"
    # Spaces between digits are read only as digit-group separators ("1 234.00", "12 34 567.89"). The grouping check
    # below then rejects runs that are really separate numbers ("5 10", "18 1,800.00") instead of merging them.
    s = s.replace(" ", ",")
    if not re.fullmatch(r"\d{1,3}(,\d{2,3})+(\.\d+)?|\d+(\.\d+)?|\.\d+", s):
        return None
    if not _valid_grouping(s):
        return None
    try:
        value = Decimal(s.replace(",", ""))
    except InvalidOperation:
        return None
    if negative:
        if not allow_negative:
            return None
        value = -value
    return value


_OCR_ZERO = re.compile(r"(?<=\d)[OoQ]|[OoQ](?=\d)")
_DOTTED_GROUPS = re.compile(r"(?<![\d,])(?<!\d\.)(\d{1,3}(?:\.\d{2,3})+)\.(\d{2})(?![\d.,])")
_ODD_DECIMAL = re.compile(r"(?<=\d)[;:](?=\d{2}(?![\d.,;:]))")
_ODD_GROUP = re.compile(r"(?<=\d)[;:](?=\d{3}[.,]\d{2}(?!\d))")


def repair_ocr_number(text: str) -> str | None:
    """The text of an OCR'd number cell with two common misreads undone, or None when there is nothing to undo.

    * a letter O or Q touching a digit is a zero ("1Q MTR", "2O0.00");
    * an amount with several dots had its digit-group commas read as dots ("1.450.00"): the last dot is the
      decimal point. A single dot ("1.450") is left alone, because it may be a real decimal;
    * a separator read as ";" or ":" (fax, blur): before the last two digits it is the decimal point
      ("1,966:20"), before three digits and the decimals it is a digit-group comma ("91;214.00").

    Every repair replaces one character with one, so positions in the text stay valid.

    Only for cells already known to hold a number. The caller must mark the result uncertain."""
    s = text
    while True:
        t = _OCR_ZERO.sub("0", s)
        if t == s:
            break
        s = t
    s = _ODD_DECIMAL.sub(".", s)
    s = _ODD_GROUP.sub(",", s)
    s = _DOTTED_GROUPS.sub(lambda m: m.group(1).replace(".", ",") + "." + m.group(2), s)
    return s if s != text else None


def find_amounts(text: str) -> list[tuple[Decimal, int, int]]:
    """All amount-like tokens in a line, with their character span."""
    out: list[tuple[Decimal, int, int]] = []
    for m in NUMBER_TOKEN.finditer(text):
        num = m.group("num")
        if not _valid_grouping(num):
            continue
        try:
            v = Decimal(num.replace(",", ""))
        except InvalidOperation:
            continue
        if (m.group("open") and m.group("close")) or m.group("sign"):
            v = -v
        out.append((v, m.start(), m.end()))
    return out


def parse_percent(text: str | None) -> Decimal | None:
    if not text:
        return None
    m = re.search(r"(?<![\d.,])(\d{1,3}(?:\.\d{1,3})?)\s*%", text)  # the whole number: "118%" is not 18%
    if not m:
        m = re.fullmatch(r"\s*(\d{1,2}(?:\.\d{1,3})?)\s*", text)
    if not m:
        return None
    return Decimal(m.group(1))


# ---------------------------------------------------------------------------------------------- words
_UNITS = {
    "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
    "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
    "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20, "thirty": 30,
    "forty": 40, "fourty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
}  # fmt: skip
_SCALES = {
    "hundred": 100,
    "thousand": 1_000,
    "lakh": 100_000,
    "lakhs": 100_000,
    "lac": 100_000,
    "lacs": 100_000,
    "million": 1_000_000,
    "crore": 10_000_000,
    "crores": 10_000_000,
    "billion": 1_000_000_000,
}


def _words_to_int(words: list[str]) -> int | None:
    """Convert a run of number words (no currency) to an integer. Supports Indian and western scales."""
    if not words:
        return None
    total = 0
    current = 0
    seen = False
    for w in words:
        if w in _UNITS:
            current += _UNITS[w]
            seen = True
        elif w == "hundred":
            current = (current or 1) * 100
            seen = True
        elif w in _SCALES:
            scale = _SCALES[w]
            if total and total <= scale:
                # a larger scale multiplies everything before it: "one thousand two hundred crore"
                total = (total + current) * scale
            else:
                # e.g. "one crore twenty lakh": crore > lakh, so accumulate per scale
                total += (current or 1) * scale
            current = 0
            seen = True
        elif w in {"and", "&"}:
            continue
        else:
            return None
    return total + current if seen else None


def parse_amount_in_words(text: str | None) -> Decimal | None:
    """Parse "Rupees One Lakh Twenty Thousand Five Hundred and Fifty Paise Only" -> Decimal('120500.50')."""
    if not text:
        return None
    s = re.sub(r"[^a-z&\s-]", " ", text.lower()).replace("-", " ")
    s = re.sub(r"^\s*(?:(?:amount|total|chargeable|in\s+words)\s*)*", " ", s)  # "Amount Chargeable (in words):"
    s = re.sub(r"\b(indian|inr|rupees?|rs|only|the sum of|sum of)\b", " ", s)
    tokens = s.split()
    if not tokens:
        return None
    if "paise" in tokens or "paisa" in tokens:
        idx = tokens.index("paise") if "paise" in tokens else tokens.index("paisa")
        before = tokens[:idx]
        # split rupee part from paise part at the last "and"
        if "and" in before:
            cut = len(before) - 1 - before[::-1].index("and")
            rupee_words, paise_words = before[:cut], before[cut + 1 :]
        else:
            rupee_words, paise_words = [], before
        rupees = _words_to_int(rupee_words) if rupee_words else 0
        paise = _words_to_int(paise_words)
        if rupees is None or paise is None or paise >= 100:
            return None
        return Decimal(rupees) + Decimal(paise) / 100
    value = _words_to_int(tokens)
    return Decimal(value) if value is not None else None


def amount_to_words_indian(value: Decimal) -> str:
    """Render an amount in the Indian numbering system (used for test fixtures and display)."""
    if value < 0:
        raise ValueError(f"amount_to_words_indian does not render negative amounts: {value}")
    value = money(value)
    rupees = int(value)
    paise = int((value - rupees) * 100)

    def two(n: int) -> str:
        names = {v: k.title() for k, v in _UNITS.items() if k != "fourty"}
        if n < 20:
            return names[n]
        tens, ones = divmod(n, 10)
        return names[tens * 10] + (" " + names[ones] if ones else "")

    def three(n: int) -> str:
        h, rest = divmod(n, 100)
        parts = []
        if h:
            parts.append(two(h) + " Hundred")
        if rest:
            parts.append(two(rest))
        return " ".join(parts)

    if rupees == 0:
        words = "Zero"
    else:
        parts = []
        crore, rem = divmod(rupees, 10_000_000)
        lakh, rem = divmod(rem, 100_000)
        thousand, rem = divmod(rem, 1000)
        if crore:
            parts.append(
                (amount_to_words_indian(Decimal(crore)).removeprefix("Rupees ").removesuffix(" Only")) + " Crore"
            )
        if lakh:
            parts.append(two(lakh) + " Lakh")
        if thousand:
            parts.append(two(thousand) + " Thousand")
        if rem:
            parts.append(three(rem))
        words = " ".join(parts)
    out = f"Rupees {words}"
    if paise:
        out += f" and {two(paise)} Paise"
    return out + " Only"
