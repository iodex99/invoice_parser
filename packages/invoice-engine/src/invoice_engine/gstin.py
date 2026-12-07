"""GSTIN format/checksum validation and GST state codes.

GSTIN structure (15 chars): 2-digit state code, 10-char PAN, 1 entity code, 'Z' (default), 1 check character.
The check character uses the GSTN mod-36 algorithm over the first 14 characters.
Special registrations (UIN for embassies, TDS/TCS deductors, NRTP, OIDAR) share the same checksum; their
structure differs in characters 3-14 and is accepted with ``strict_pan=False``.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"

# GST state / UT codes (CBIC). 26 now denotes the merged UT of Dadra & Nagar Haveli and Daman & Diu
# (code 25 was Daman & Diu before 26-Jan-2020 and remains valid on older registrations).
STATE_CODES: dict[str, str] = {
    "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh",
    "05": "Uttarakhand", "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh",
    "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur",
    "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal",
    "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat",
    "25": "Daman and Diu", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra",
    "28": "Andhra Pradesh (Old)", "29": "Karnataka", "30": "Goa", "31": "Lakshadweep", "32": "Kerala",
    "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands", "36": "Telangana",
    "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory", "99": "Centre Jurisdiction",
}  # fmt: skip

# Union territories without legislature levy UTGST instead of SGST.
UTGST_STATE_CODES = {"04", "25", "26", "31", "35", "38"}

_STATE_ALIASES: dict[str, str] = {
    "orissa": "21", "pondicherry": "34", "j&k": "01", "j & k": "01", "new delhi": "07", "nct of delhi": "07",
    "andaman & nicobar islands": "35", "a&n islands": "35", "dadra & nagar haveli": "26",
    "daman & diu": "26", "uttaranchal": "05", "telengana": "36", "chattisgarh": "22",
}  # fmt: skip

GSTIN_RE = re.compile(r"\b(\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b")
# For scanning text: OCR often glues a GSTIN to its label ("GSTIN/UIN07AAP..."), so only adjacent digits are
# excluded; the fixed structure plus the checksum make accidental matches inside longer tokens negligible.
GSTIN_SCAN_RE = re.compile(r"(?<!\d)(\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z])(?!\d)")
# Looser pattern for candidates in OCR text (letters misread in digit positions, Z position misread). It is
# applied to upper-cased text, so a lower-case "l" read for "1" arrives as "L". Separators are not tolerated here.
GSTIN_LOOSE_RE = re.compile(r"(?<![A-Z0-9])([0-9OILS]{2}[A-Z0-9]{10}[0-9A-Z]{3})(?![A-Z0-9])")
PAN_RE = re.compile(r"\b([A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z])\b")


def checksum_char(first14: str) -> str:
    factor, total, mod = 2, 0, len(_ALPHABET)
    for ch in reversed(first14):
        code = _ALPHABET.index(ch)
        addend = factor * code
        factor = 1 if factor == 2 else 2
        total += addend // mod + addend % mod
    return _ALPHABET[(mod - total % mod) % mod]


@dataclass(frozen=True)
class GstinCheck:
    gstin: str
    valid_format: bool
    valid_checksum: bool
    state_code: str | None
    state_name: str | None
    pan: str | None
    reason: str | None = None

    @property
    def valid(self) -> bool:
        return self.valid_format and self.valid_checksum and self.state_name is not None


def normalise(raw: str) -> str:
    return re.sub(r"[\s\-./:]", "", raw.upper())


def validate(raw: str, *, strict_pan: bool = True) -> GstinCheck:
    g = normalise(raw)
    if len(g) != 15 or not all(c in _ALPHABET for c in g):
        return GstinCheck(g, False, False, None, None, None, "GSTIN must be 15 alphanumeric characters")
    fmt_ok = bool(GSTIN_RE.fullmatch(g)) if strict_pan else bool(re.fullmatch(r"\d{2}[0-9A-Z]{13}", g))
    state = g[:2]
    state_name = STATE_CODES.get(state)
    cs_ok = checksum_char(g[:14]) == g[14]
    reason = None
    if not fmt_ok:
        reason = "GSTIN structure is invalid"
    elif state_name is None:
        reason = f"Unknown GST state code {state}"
    elif not cs_ok:
        reason = "GSTIN check character does not match"
    pan = g[2:12] if PAN_RE.fullmatch(g[2:12]) else None
    return GstinCheck(g, fmt_ok, cs_ok, state, state_name, pan, reason)


# Characters OCR commonly confuses, by expected class at each GSTIN position.
_TO_DIGIT = {"O": "0", "D": "0", "Q": "0", "I": "1", "L": "1", "Z": "2", "S": "5", "B": "8", "G": "6"}
_TO_ALPHA = {"0": "O", "1": "I", "2": "Z", "5": "S", "8": "B", "6": "G"}
# position classes for a standard GSTIN: d d A A A A A d d d d A x Z x
_CLASSES = "ddAAAAAddddAxZx"


def repair_ocr(raw: str) -> str | None:
    """Fix OCR digit/letter confusions using the GSTIN positional structure.

    The repaired value is only returned if it then passes the checksum; this keeps the repair
    evidence-based instead of guessing.
    """
    g = normalise(raw)
    if len(g) != 15:
        return None
    out = []
    for ch, cls in zip(g, _CLASSES, strict=True):
        if cls == "d":
            out.append(_TO_DIGIT.get(ch, ch))
        elif cls == "A":
            out.append(_TO_ALPHA.get(ch, ch))
        elif cls == "Z":
            out.append("Z" if ch in {"2", "Z"} else ch)
        else:
            out.append(ch)
    fixed = "".join(out)
    check = validate(fixed)
    return fixed if check.valid else None


def find_gstins(text: str) -> list[tuple[str, int, bool]]:
    """Return (gstin, char_offset, repaired) for every GSTIN found in text (valid checksum only)."""
    results: list[tuple[str, int, bool]] = []
    seen: set[str] = set()
    upper = text.upper()
    for m in GSTIN_SCAN_RE.finditer(upper):
        g = m.group(1)
        if validate(g).valid and g not in seen:
            seen.add(g)
            results.append((g, m.start(), False))
    for m in GSTIN_LOOSE_RE.finditer(upper):
        cand = m.group(1)
        if cand in seen:
            continue
        fixed = repair_ocr(cand)
        if fixed and fixed not in seen:
            seen.add(fixed)
            results.append((fixed, m.start(), fixed != cand))
    results.sort(key=lambda r: r[1])
    return results


def state_code_for_name(name: str | None) -> str | None:
    if not name:
        return None
    n = re.sub(r"\s+", " ", name.strip().lower())
    n = re.sub(r"^\d{2}\s*[-:]?\s*", "", n)  # "27 - Maharashtra"
    if n in _STATE_ALIASES:
        return _STATE_ALIASES[n]
    n = re.sub(r"\s*&\s*", " and ", n)  # "Jammu & Kashmir"
    if n in _STATE_ALIASES:
        return _STATE_ALIASES[n]
    for code, state in STATE_CODES.items():
        if state.lower() == n:
            return code
    # A state name inside the text: the longest one wins ("Dadra and Nagar Haveli and Daman and Diu" also contains
    # "Daman and Diu").
    contained = [(len(state), code) for code, state in STATE_CODES.items() if state.lower() in n]
    if contained:
        return max(contained)[1]
    # The text is part of a state name: only when exactly one state fits ("Pradesh" fits several: not guessed).
    partial = [code for code, state in STATE_CODES.items() if len(n) > 4 and n in state.lower()]
    return partial[0] if len(partial) == 1 else None


def is_ut_without_legislature(state_code: str | None) -> bool:
    return state_code in UTGST_STATE_CODES
