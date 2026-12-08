"""Layout-aware structured extraction of invoice header, parties and totals.

The extractor combines: label dictionaries, spatial relationships (value right of / below a label),
party blocks (Bill To / Ship To / Seller), GSTIN proximity, pattern validation and the line-item table.
It never invents values: a field is either backed by a located piece of text or left missing.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import Any

from . import dates, gstin, numbers
from .doctype import classify_title, detect_cancelled, detect_copy_marking
from .models import (
    BBox,
    DocumentInfo,
    ExtractedInvoice,
    Field,
    FieldStatus,
    Method,
    Party,
    Totals,
)
from .tables import extract_line_items, find_table_header
from .text import Line, PageText, Word

OCR_UNCERTAIN = 0.80  # OCR word confidence below which a value is marked uncertain


@dataclass
class Hit:
    text: str
    page: int
    bbox: BBox
    conf: float
    source: str
    rule: str
    line_index: int


def _method(source: str) -> Method:
    return Method.OCR if source == "ocr" else Method.PDF_TEXT


def _status(conf: float, source: str) -> FieldStatus:
    return FieldStatus.UNCERTAIN if source == "ocr" and conf < OCR_UNCERTAIN else FieldStatus.OK


def _field(value, hit: Hit, *, status: FieldStatus | None = None) -> Field[Any]:  # type: ignore[no-untyped-def]
    return Field.found(
        value,
        hit.text,
        _method(hit.source),
        page=hit.page,
        bbox=hit.bbox,
        confidence=hit.conf,
        rule=hit.rule,
        status=status or _status(hit.conf, hit.source),
    )


class Doc:
    """All lines of a logical document across its pages, with helpers for label lookup."""

    def __init__(self, pages: list[PageText]) -> None:
        self.pages = pages
        self.lines: list[Line] = [ln for p in pages for ln in p.lines()]
        self.source = pages[0].source if pages else "none"

    def page_source(self, line: Line) -> str:
        for p in self.pages:
            if p.index == line.page:
                return "ocr" if p.source == "ocr" else "pdf_text"
        return "pdf_text"

    def hit(
        self, line: Line, li: int, rule: str, start: int | None = None, end: int | None = None, text: str | None = None
    ) -> Hit:
        bbox = line.span_bbox(start, end) if start is not None and end is not None else line.bbox
        src = self.page_source(line)
        conf = line.conf if src == "ocr" else 1.0
        if src == "ocr" and start is not None and end is not None:
            confs = [w.conf for w in line.words if bbox.x0 - 1e-6 <= w.x0 and w.x1 <= bbox.x1 + 1e-6]
            conf = min(confs) if confs else conf
        return Hit(text if text is not None else line.text, line.page, bbox, conf, src, rule, li)

    def first_page_lines(self) -> list[tuple[int, Line]]:
        if not self.lines:
            return []
        p0 = self.lines[0].page
        return [(i, ln) for i, ln in enumerate(self.lines) if ln.page == p0]

    def title_text(self) -> str:
        return "\n".join(ln.text for _, ln in self.first_page_lines() if ln.y1 < 0.35)

    def full_text(self) -> str:
        return "\n".join(ln.text for ln in self.lines)


# ------------------------------------------------------------------------------------------ labels
_SEP = r"\s*(?:[:#\-.]|no\.?|number)*\s*[:\-#]?\s*"
LABELS: dict[str, list[str]] = {
    "invoice_number": [
        r"invoice\.?\s*(?:no|number|#|num)",
        r"inv\.?\s*(?:no|#)",
        r"bill\.?\s*(?:no|number)",
        r"tax\s+invoice\s*(?:no|#)",
        r"document\s*(?:no|number)",
        r"doc\.?\s*no",
        r"credit\s+note\s*(?:no|number|#)",
        r"debit\s+note\s*(?:no|number|#)",
        r"(?<![A-Za-z]\s)note\s*(?:no\b|number|#)",  # "Note # CN/25-26/015" under a CREDIT NOTE title; not "Delivery Note No"
        r"voucher\s*no",
        r"invoice\s*serial\s*no",
        r"serial\s+no\.?\s+of\s+invoice",
    ],
    "invoice_date": [
        r"invoice\s*date",
        r"inv\.?\s*date",
        r"bill\s*date",
        r"date\s+of\s+invoice",
        r"document\s*date",
        r"credit\s+note\s+date",
        r"debit\s+note\s+date",
        r"dated",
        r"\bdate\b",
    ],
    "due_date": [r"due\s*date", r"payment\s+due(?:\s+date)?", r"pay\s+by"],
    "po_number": [
        r"p\.?\s?o\.?\s*(?:no|number|#)",
        r"purchase\s+order\s*(?:no|number)",
        r"buyer'?s?\s+order\s*no",
        r"order\s*(?:no|ref)",
    ],
    "challan_number": [r"(?:delivery\s+)?challan\s*no", r"d\.?\s?c\.?\s*no", r"delivery\s+note\s*no"],
    "eway_bill_number": [r"e[\s-]?way\s*bill\s*(?:no|number)?", r"ewb\s*no"],
    "irn": [r"\birn\b"],
    "ack_number": [r"ack(?:nowledgement)?\.?\s*(?:no|number)"],
    "ack_date": [r"ack(?:nowledgement)?\.?\s*date"],
    "reference_number": [r"(?:your\s+)?ref(?:erence)?\.?\s*(?:no|number)", r"other\s+references?"],
    "original_invoice_number": [
        r"(?:original|orig\.?|against)\s+invoice\s*(?:no|number|ref)",
        r"ref(?:erence)?\s+invoice\s*no",
    ],
    "place_of_supply": [r"place\s+of\s+supply", r"\bpos\b"],
    "reverse_charge": [r"reverse\s+charge(?:\s+applicable)?", r"tax\s+payable\s+on\s+reverse\s+charge"],
}

_INV_NO_TOKEN = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9/\-_.#]*[A-Za-z0-9/#])?")  # never ends in "." or "-"
_NOT_INV_NO = re.compile(r"^(date|dated|no|number|gstin|invoice|bill|copy|original|page)$", re.I)


def _label_regex(name: str) -> re.Pattern[str]:
    return re.compile(r"(?i)(?<![A-Za-z])(" + "|".join(LABELS[name]) + r")\.?" + _SEP)


_OWN_NUMBER_OR_DATE = {"invoice_number", "invoice_date"}
_REFERS_TO_OTHER = re.compile(r"(?i)\b(?:original|orig\.?|against|ref(?:erence)?\.?|reference\s+to)\s*$")


def find_labelled_value(
    doc: Doc, name: str, value_re: re.Pattern[str], *, validate: object = None, max_lines: int | None = None
) -> Hit | None:
    """Find ``value_re`` right of a label on the same line, else in the same column on the next line."""
    label_re = _label_regex(name)
    lines = doc.lines if max_lines is None else doc.lines[:max_lines]
    for li, line in enumerate(lines):
        text = line.text
        for lm in label_re.finditer(text):
            if name in _OWN_NUMBER_OR_DATE and _REFERS_TO_OTHER.search(text[: lm.start()]):
                continue  # "Original Invoice No." on a credit note is the other document's number
            rest_start = lm.end()
            # same line, right of the label, before the next wide gap+label
            seg_end = len(text)
            nxt = re.search(r"\s{3,}[A-Za-z][A-Za-z .]{2,25}[:#]", text[rest_start:])
            if nxt:
                seg_end = rest_start + nxt.start()
            for vm in value_re.finditer(text, rest_start, seg_end):
                val = vm.group(1) if vm.groups() else vm.group(0)
                if validate is None or validate(val):  # type: ignore[operator]
                    return doc.hit(line, li, f"label:{name}", vm.start(), vm.end(), val)
            # next line(s): value under the label (column aligned)
            lbox = line.span_bbox(lm.start(), lm.end())
            for lj in range(li + 1, min(li + 3, len(doc.lines))):
                below = doc.lines[lj]
                if below.page != line.page or below.y0 - line.y1 > 0.04:
                    break
                cand_words = [w for w in below.words if w.x1 > lbox.x0 - 0.02 and w.x0 < lbox.x1 + 0.25]
                if not cand_words:
                    continue
                cand_text = " ".join(w.text for w in cand_words)
                for vm in value_re.finditer(cand_text):
                    val = vm.group(1) if vm.groups() else vm.group(0)
                    if validate is None or validate(val):  # type: ignore[operator]
                        x0 = min(w.x0 for w in cand_words)
                        x1 = max(w.x1 for w in cand_words)
                        bb = BBox(x0=x0, y0=below.y0, x1=x1, y1=below.y1)
                        src = doc.page_source(below)
                        return Hit(val, below.page, bb, min(w.conf for w in cand_words), src, f"label_below:{name}", lj)
    return None


# OCR often reads the "/" before a financial year as a letter: "KAV/25-26/0108" -> "KAVI25-26/0108".
_SLASH_MISREAD = re.compile(r"[A-Za-z][Il|](?:20)?\d{2}-\d{2}(?!\d)")


_GLUED_SUFFIX = re.compile(r"[a-z](?:LLP|Ltd|Pvt|Limited|Private|Industries|Enterprises|Traders)(?![a-z])")


def _flag_glued_suffix(f: Field[str]) -> None:
    """Mark, never change, an OCR'd name whose company suffix is glued to the word before it ("Delta RetailLLP")."""
    ev = f.evidence
    if f.value and ev and ev.method == Method.OCR and f.status == FieldStatus.OK and _GLUED_SUFFIX.search(f.value):
        f.status = FieldStatus.UNCERTAIN
        f.messages.append("OCR may have lost a space in this name; check it against the page.")


def _flag_unconfirmed_name(p: Party) -> None:
    """Mark, never change, an OCR'd party name when the GSTIN printed with it could not be read.

    A valid GSTIN (its checksum) shows that OCR read the party's block cleanly. Without one, nothing on the page
    confirms a confident misreading such as "Electricais" for "Electricals"."""
    f, ev = p.legal_name, p.legal_name.evidence
    if not (f.value and ev and ev.method == Method.OCR and f.status == FieldStatus.OK):
        return
    if p.gstin.value and gstin.validate(p.gstin.value).valid:
        return
    f.status = FieldStatus.UNCERTAIN
    f.messages.append("The GSTIN printed with this name could not be read, so nothing confirms the name.")


def _flag_slash_misread(f: Field[str]) -> None:
    """Mark, never change, an OCR'd number where a letter sits in the usual place of a "/"."""
    ev = f.evidence
    if f.value and ev and ev.method == Method.OCR and f.status == FieldStatus.OK and _SLASH_MISREAD.search(f.value):
        f.status = FieldStatus.UNCERTAIN
        f.messages.append("OCR may have read a '/' as a letter here; check it against the page.")


def _is_inv_no(v: str) -> bool:
    return bool(re.search(r"\d", v)) and not _NOT_INV_NO.match(v) and len(v) <= 40 and not gstin.GSTIN_RE.fullmatch(v)


# ------------------------------------------------------------------------------------------ parties
_BUYER_LABEL = re.compile(
    r"(?i)\b(bill(?:ed)?[\s:.]*to|buyer(?:'s)?(?!'?s?\s*(?:order|ref|p\.?\s?o\b|purchase))"
    r"(?:\s*[(\[]?\s*[bs]il+(?:ed)?\s*to\s*[)\]]?)?|sold\s*to|customer(?:\s+name)?|"
    r"details\s+of\s+(?:receiver|recipient|buyer)|recipient|invoice\s+to|m/s\.?)(?![A-Za-z])"
)
_SHIP_LABEL = re.compile(
    r"(?i)\b(ship(?:ped)?\s*to|consignee|delivery\s+address|details\s+of\s+consignee|deliver\s+to)\b"
)
_SELLER_LABEL = re.compile(r"(?i)\b(sold\s*by|sel+er|supplier|vendor|from|details\s+of\s+supplier|billed\s+by)\b")
_ADDRESS_STOP = re.compile(
    r"(?i)\b(gstin|gst\s*no|state\s*(?:code|name)?|pan|phone|ph\.?|mobile|mob|tel|email|e-mail|contact|"
    r"invoice|date|place\s+of\s+supply|cin|fssai|website)(?![a-z])"  # not \b: OCR may glue "Phone020-..."
)
# what follows a detail label: a number, a separator before one, "No"/"Code"/"Name", or the end of the line
_DETAIL_AFTER = re.compile(r"(?i)\s*(?:(?:no|number|code|name|id)\b|[-.]?\s*[:#=+\d]|\.?\s*$)")


def _is_detail_line(s: str) -> bool:
    """A contact or reference line ("Mobile: 98...", "State Code 27", "Invoice No ..."), not a name or address.
    The label word inside a name ("Galaxy Mobile Distributors", "Vision Contact Lenses") does not count."""
    s = s.strip()
    return any(m.start() == 0 or _DETAIL_AFTER.match(s, m.end()) for m in _ADDRESS_STOP.finditer(s))


_PINCODE = re.compile(r"(?<!\d)([1-9]\d{2})\s?(\d{3})(?!\d)")
_PHONE = re.compile(
    r"(?i)(?:ph(?:one)?|mob(?:ile)?|tel|contact)\.?\s*(?:no\.?)?\s*[:\-]?\s*(\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5}|0\d{2,4}[\s-]?\d{6,8})"
)
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
# a line that is plainly an address, so it cannot be the party's name
_ADDRESS_START = re.compile(
    r"(?i)^(?:no\.?\s*\d|\d|#\s*\d|plot|shop|flat|door|h\.?\s?no|house\s+no|survey|sy\.?\s?no|gala|office\s+no|"
    r"unit\s+(?:no|\d)|building|bldg|ground\s+floor|\w+\s+floor\b)"
)
_ADDRESS_WORD = re.compile(
    r"(?i)\b(road|rd\.|street|cross|nagar|marg|lane|sector|phase|estate|industrial\s+area|colony|"
    r"layout|chowk|society|apartments?|complex|near|opp\.?|behind|taluka|tehsil)\b"
)
_COMPANY_SUFFIX = re.compile(
    r"(?i)\b(pvt\.?\s*ltd|private\s+limited|limited|ltd\.?|llp|enterprises?|traders?|industries|corporation|"
    r"agencies|& co\.?|and\s+co\.?|company|associates|solutions|services|exports?|impex|distributors?|"
    r"stores?|mart|pharma|textiles?|steels?|motors|foods|technologies)\b"
)


_MONTH_WORD = re.compile(r"(?i)^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?$")


def _only_references(s: str) -> bool:
    """Nothing but numbers, codes and dates ("SHR/25-26/0104 30-Jun-25"): an invoice number and date that OCR put on
    the name's line, never a name. A name has at least one word without digits ("3M India Ltd")."""
    words = [w for w in re.split(r"[\s,;:|]+", s) if w and not re.search(r"\d", w)]
    return not any(re.search(r"[A-Za-z]{2}", w) and not _MONTH_WORD.match(w) for w in words)


def _looks_like_address(s: str) -> bool:
    if _PINCODE.search(s):
        return True
    if _COMPANY_SUFFIX.search(s):
        return False  # "3M India Ltd", "24x7 Solutions": a name, even if it starts with a digit
    return bool(_ADDRESS_START.match(s) or _ADDRESS_WORD.search(s))


@dataclass
class Block:
    kind: str  # seller | buyer | consignee
    page: int
    x0: float
    x1: float
    lines: list[tuple[int, Line]]
    top: float = 1.0  # y of the label line: the block starts here even when the label has nothing beside it


def _column_words(line: Line, x0: float, x1: float) -> tuple[list[Word], float]:
    """Words of `line` that belong to the column starting at x0.

    Side-by-side blocks (seller details left, invoice details right) share text lines. A segment that starts
    well to the right of the column's own text is another column: it is excluded and the column's right edge
    is narrowed to it, so later lines are cut at the same place.
    """
    words: list[Word] = []
    for seg in line.segments():
        sx0, sx1 = seg[0].x0, seg[-1].x1
        if sx1 < x0:
            continue
        if sx0 >= x1:
            break
        if not words and sx0 > x0 + 0.25:
            break  # nothing in this column on this line; the text is in a column further right
        if words and sx0 > x0 + 0.15:
            x1 = sx0 - 0.005
            break
        words.extend(w for w in seg if x0 <= w.cx <= x1)
    return words, x1


def _block_below(
    doc: Doc, li: int, label_end_x: float, label_x0: float, kind: str, rest: str, stop_at: int | None = None
) -> Block:
    line = doc.lines[li]
    collected: list[tuple[int, Line]] = []
    # column extent: from label x0 to next big gap on label line
    x0 = max(0.0, label_x0 - 0.01)
    x1 = 1.0
    for seg in line.segments():
        sx0 = seg[0].x0
        if sx0 > label_end_x + 0.05 and sx0 > x0 + 0.08:
            x1 = sx0 - 0.005
            break
    if rest.strip():
        # keep only the label's own cell (the label text itself is stripped later by _clean_name)
        own = [w for w in line.words if x0 <= w.cx <= x1]
        collected.append((li, Line(own, line.page) if own else line))
    end = min(li + 14, len(doc.lines), stop_at if stop_at is not None and stop_at > li else len(doc.lines))
    for lj in range(li + 1, end):
        nxt = doc.lines[lj]
        if nxt.page != line.page:
            break
        prev_y = collected[-1][1].y1 if collected else line.y1
        if nxt.y0 - prev_y > 0.035:
            break
        words, x1 = _column_words(nxt, x0, x1)
        if not words:
            continue
        txt = " ".join(w.text for w in words)
        if collected and (_BUYER_LABEL.search(txt) or _SHIP_LABEL.search(txt)) and len(txt) < 40:
            break
        collected.append((lj, Line(words, nxt.page)))
    return Block(kind, line.page, x0, x1, collected, line.y0)


def find_party_blocks(doc: Doc, stop_at: int | None = None) -> dict[str, Block]:
    """Locate labelled seller/buyer/consignee blocks. Blocks never extend into the item table (``stop_at``)."""
    blocks: dict[str, Block] = {}
    for li, line in enumerate(doc.lines[:120]):
        text = line.text
        for regex, kind in ((_SHIP_LABEL, "consignee"), (_BUYER_LABEL, "buyer"), (_SELLER_LABEL, "seller")):
            m = regex.search(text)
            if not m or kind in blocks:
                continue
            # label must be at the start of a cell (avoid "...sold to the buyer..." sentences)
            prefix = text[: m.start()]
            if prefix.strip() and not re.search(r"\s{3,}$", prefix):
                continue
            if kind == "seller" and m.group(0).lower() == "from" and line.y0 > 0.5:
                continue
            bbox = line.span_bbox(m.start(), m.end())
            after = text[m.end() :]
            rest = after.lstrip(" :-")
            # "FROM      BILL TO": what follows a wide gap is the next cell, not this label's value
            rest_cell = "" if re.match(r"\s{3,}", after) else (re.split(r"\s{3,}", rest)[0] if rest else "")
            blocks[kind] = _block_below(doc, li, bbox.x1, bbox.x0, kind, rest_cell, stop_at)
    return blocks


def _clean_name(s: str) -> str:
    s = s.strip()
    for _ in range(3):  # stacked labels: "Buyer (Bill to)"
        prev, s = s, _LABEL_PREFIX.sub("", s)
        if s == prev:
            break
    return re.sub(r"\s{2,}", " ", s).strip(" ,:-")


_LABEL_PREFIX = re.compile(
    r"(?i)^[(\[]?\s*(m/s\.?|messrs\.?|name\s*[:\-]?|[bs]il+(?:ed)?[\s:.]*to|ship(?:ped)?\s*to|buyer|consignee|"
    r"sold\s*by|sel+er|supplier|customer\s+name|details\s+of\s+\w+|from|billed\s*by|vendor)(?![A-Za-z])"
    r"\s*[)\]'`]?\s*[:\-]?\s*"  # also a label fragment left in brackets: "(Ship to)", "Bill to)"
)


def _fill_party(
    doc: Doc, party: Party, block_lines: list[tuple[int, Line]], all_gstins: list[tuple[str, Hit]], rule: str
) -> None:
    name_set = False
    address: list[str] = []
    boxes: list[BBox] = []
    for li, ln in block_lines:
        text = ln.text
        cleaned = _clean_name(text)
        if not cleaned:
            continue
        if _DOC_TITLE.fullmatch(cleaned):
            continue
        if not name_set and _only_references(cleaned):
            continue
        if not name_set and not _is_detail_line(cleaned) and re.search(r"[A-Za-z]{2}", cleaned):
            if _looks_like_address(cleaned):
                name_set = True  # the block starts with its address: there is no name to read here
            else:
                party.legal_name = _field(cleaned, doc.hit(ln, li, f"{rule}:name", text=cleaned))
                name_set = True
                boxes.append(ln.bbox)
                continue
        if not name_set:
            continue
        g = gstin.find_gstins(text)
        if g and not party.gstin.value:
            party.gstin = _gstin_field(doc, ln, li, g[0], f"{rule}:gstin")
        st = re.search(
            r"(?i)state\s*(?:name)?\s*[:\-]?\s*([A-Za-z &]+?)(?:\s*,?\s*(?:state\s*)?code\s*[:\-]?\s*(\d{2}))?\s*$",
            text,
        )
        if st and not party.state.value:
            party.state = _field(st.group(1).strip(), doc.hit(ln, li, f"{rule}:state", text=st.group(1).strip()))
            if st.group(2):
                party.state_code = _field(st.group(2), doc.hit(ln, li, f"{rule}:state_code", text=st.group(2)))
        ph = _PHONE.search(text)
        if ph and not party.phone.value:
            party.phone = _field(ph.group(2), doc.hit(ln, li, f"{rule}:phone", text=ph.group(2)))
        em = _EMAIL.search(text)
        if em and not party.email.value:
            party.email = _field(em.group(0), doc.hit(ln, li, f"{rule}:email", text=em.group(0)))
        pan = re.search(r"(?i)\bpan\s*(?:no)?\.?\s*[:\-]?\s*([A-Z]{5}\d{4}[A-Z])\b", text)
        if pan and not party.pan.value:
            party.pan = _field(pan.group(1).upper(), doc.hit(ln, li, f"{rule}:pan", text=pan.group(1)))
        if _is_detail_line(text):
            continue
        address.append(cleaned)
        boxes.append(ln.bbox)
        pm = _PINCODE.search(cleaned)
        if pm and not party.pincode.value:
            party.pincode = _field(pm.group(1) + pm.group(2), doc.hit(ln, li, f"{rule}:pincode", text=pm.group(0)))
    party.address_lines = address[:6]
    if boxes:
        b = boxes[0]
        for o in boxes[1:]:
            b = b.union(o)
        party.address_evidence = Field.found(
            "", None, _method(doc.source), page=block_lines[0][1].page, bbox=b
        ).evidence
    if party.gstin.value:
        _derive_from_gstin(party)


def _gstin_field(doc: Doc, ln: Line, li: int, g: tuple[str, int, bool], rule: str) -> Field[str]:
    value, offset, repaired = g
    hit = doc.hit(ln, li, rule, offset, offset + 15, value)
    status = FieldStatus.UNCERTAIN if repaired else None
    f: Field[str] = _field(value, hit, status=status)
    if repaired:
        f.messages.append(
            "GSTIN characters were corrected from OCR confusions; the corrected value passes the checksum."
        )
    return f


def _derive_from_gstin(party: Party) -> None:
    check = gstin.validate(party.gstin.value or "")
    if not check.valid:
        party.gstin.status = FieldStatus.INVALID
        party.gstin.messages.append(check.reason or "Invalid GSTIN")
        return
    if not party.state_code.value and check.state_code:
        party.state_code = Field.found(check.state_code, None, Method.DERIVED, rule="gstin_state_code")
    if not party.state.value and check.state_name:
        party.state = Field.found(check.state_name, None, Method.DERIVED, rule="gstin_state_code")
    if not party.pan.value and check.pan:
        party.pan = Field.found(check.pan, None, Method.DERIVED, rule="gstin_pan")


def _all_gstins(doc: Doc) -> list[tuple[str, Hit, bool]]:
    out = []
    for li, ln in enumerate(doc.lines):
        for g, off, repaired in gstin.find_gstins(ln.text):
            out.append((g, doc.hit(ln, li, "gstin_scan", off, off + 15, g), repaired))
    return out


# A document title or copy marking, also as OCR glues it ("TAXINVOICE"): never a party's name or address.
_DOC_TITLE = re.compile(
    r"(?i)\W*(?:(?:tax|retail|commercial|gst|proforma|pro-forma)?\s*invoice|bill\s*of\s*supply|"
    r"credit\s*note|debit\s*note|e-?invoice|cash\s*memo|"
    r"(?:original|duplicate|triplicate)(?:\s*copy)?(?:\s*(?:for|of)\s*(?:the\s*)?(?:recipient|buyer|transporter|"
    r"supplier|seller|consignee)|\s*copy)?)\W*"
)


def _seller_block_from_letterhead(doc: Doc, blocks: dict[str, Block]) -> list[tuple[int, Line]]:
    """When there is no explicit seller label, the letterhead (top of page 1, above buyer/title) is the seller."""
    first = doc.first_page_lines()
    if not first:
        return []
    limit_y = min([b.top for k, b in blocks.items() if k != "seller" and b.page == first[0][1].page] + [0.42])
    out = []
    for li, ln in first:
        if ln.y0 >= limit_y:
            break
        txt = ln.text.strip()
        if _DOC_TITLE.fullmatch(txt):
            continue
        out.append((li, ln))
    return _letterhead_column(out)


def _letterhead_column(lines: list[tuple[int, Line]]) -> list[tuple[int, Line]]:
    """Keep the seller's own column of a letterhead that shares its lines with invoice details on the right.

    When the name line has a second cell well to its right (a Tally-style header: name on the left, invoice number
    and date on the right), only the words left of that cell belong to the seller, on every letterhead line.
    """
    name_line = next(
        (
            ln
            for _, ln in lines
            if not _is_detail_line(ln.text) and re.search(r"[A-Za-z]{2}", ln.text) and not _only_references(ln.text)
        ),
        None,
    )
    if name_line is None:
        return lines
    segs = name_line.segments()
    if len(segs) < 2 or segs[0][0].x0 > 0.4 or segs[1][0].x0 < segs[0][-1].x1 + 0.05:
        return lines
    x0, x1 = segs[0][0].x0 - 0.01, segs[1][0].x0 - 0.005
    out: list[tuple[int, Line]] = []
    for li, ln in lines:
        words = [w for w in ln.words if x0 <= w.cx <= x1]
        if words:
            out.append((li, Line(words, ln.page)))
    return out


def _name_from_letterhead(doc: Doc, exclude: set[str]) -> Field[str]:
    """The seller's name printed in the letterhead (a coloured band, a centred heading) when the labelled seller
    block holds only an address. Read from the page, never made up; uncertain unless the seller's GSTIN is printed
    right below it."""
    first = doc.first_page_lines()
    for k, (li, ln) in enumerate(first):
        if ln.y0 > 0.3:
            break
        for seg in ln.segments():
            txt = " ".join(w.text for w in seg).strip()
            if (
                not _COMPANY_SUFFIX.search(txt)
                or _is_detail_line(txt)
                or _looks_like_address(txt)
                or re.match(r"(?i)(for|from|to|bill|ship)\b", txt)
                or txt.lower() in exclude
            ):
                continue
            nxt = first[k + 1][1] if k + 1 < len(first) else None
            sure = nxt is not None and bool(gstin.find_gstins(nxt.text)) and abs(nxt.x0 - seg[0].x0) < 0.02
            seg_line = Line(list(seg), ln.page)
            return _field(
                txt,
                doc.hit(seg_line, li, "seller:letterhead_name", text=txt),
                status=None if sure else FieldStatus.UNCERTAIN,
            )
    return Field()


# ------------------------------------------------------------------------------------------ totals
_TOTAL_RULES: list[tuple[str, re.Pattern[str]]] = [
    (
        "grand_total",
        re.compile(
            r"(?i)\b(grand\s+total|total\s+invoice\s+(?:value|amount)|invoice\s+(?:total|value)|"
            r"net\s+(?:amount|payable|total)|total\s+amount(?:\s+(?:payable|after\s+tax|due))?|"
            r"amount\s+payable|total\s+payable|bill\s+amount|total\s*\(\s*(?:inr|rs\.?|₹)\s*\))\b"
        ),
    ),
    (
        "taxable_amount",
        re.compile(
            r"(?i)\b(total\s+taxable\s+(?:value|amount)|taxable\s+(?:value|amount)|"
            r"total\s+before\s+tax|assessable\s+value)\b"
        ),
    ),
    ("subtotal", re.compile(r"(?i)\b(sub[\s-]?total)\b")),
    ("total_discount", re.compile(r"(?i)\b((?:less\s*:?\s*)?(?:trade\s+|cash\s+)?discount)\b")),
    ("cgst", re.compile(r"(?i)\b(c\.?\s?gst|central\s+(?:gst|tax))\b")),
    ("sgst", re.compile(r"(?i)\b(s\.?\s?gst|state\s+(?:gst|tax))\b")),
    ("utgst", re.compile(r"(?i)\b(ut?\.?\s?gst)\b")),  # UTGST is also printed "UGST"
    ("igst", re.compile(r"(?i)\b(i\.?\s?gst|integrated\s+(?:gst|tax))\b")),
    ("cess", re.compile(r"(?i)\b((?:gst\s+)?cess)\b")),
    (
        "freight",
        re.compile(r"(?i)\b(freight|transport(?:ation)?\s+charges?|delivery\s+charges?|shipping\s+charges?|cartage)\b"),
    ),
    ("packing", re.compile(r"(?i)\b(packing(?:\s*&\s*forwarding)?|p\s*&\s*f|forwarding)\s*(?:charges?)?\b")),
    ("other_charges", re.compile(r"(?i)\b(other\s+charges?|insurance|loading\s+charges?|handling\s+charges?)\b")),
    ("tcs", re.compile(r"(?i)\b(tcs(?:\s+u/s\s+206c)?|tax\s+collected\s+at\s+source)\b")),
    ("tds", re.compile(r"(?i)\b(tds|tax\s+deducted\s+at\s+source)\b")),
    ("round_off", re.compile(r"(?i)\b(round(?:ed|ing)?[\s-]*off|rounding(?:\s+adjustment)?)\b")),
    ("advance_received", re.compile(r"(?i)\b(advance\s+(?:received|paid))\b")),
    ("amount_paid", re.compile(r"(?i)\b(amount\s+(?:received|paid)|paid\s+amount)\b")),
    ("outstanding", re.compile(r"(?i)\b(balance\s+(?:due|payable|amount)|amount\s+due|outstanding)\b")),
]
# A line that is only "Total" (or "Total Due", "Total (INR)") and an amount. Item tables print such a row with the
# column sums before tax, so it is taken as the grand total only when other evidence on the page agrees.
_BARE_TOTAL = re.compile(
    r"(?i)^[\s:;.,'`|]*total(?:\s+due|\s*\(\s*(?:inr|rs\.?|₹)\s*\))?\s*[:\-]?\s*(?:rs\.?|inr|₹)?\s*[\d(-]"
)
_ADDS_TO_TOTAL = ("freight", "packing", "other_charges", "cgst", "sgst", "utgst", "igst", "cess", "tcs", "round_off")
_AMOUNT_WORDS = re.compile(
    r"(?i)(?:amount\s+(?:chargeable\s+)?in\s+words|in\s+words|rupees|inr)\s*[:\-]?\s*(.*\bonly\b)"
)


def _checked_bare_total(totals: Totals, cands: list[tuple[Decimal, Hit]]) -> Field[Decimal]:
    """The last bare "Total" whose amount matches the amount in words or the sum of the parts read on the page."""
    base = totals.taxable_amount.value if totals.taxable_amount.value is not None else totals.subtotal.value
    expected = None
    if base is not None:
        expected = base - (totals.total_discount.value or Decimal(0)) if totals.taxable_amount.value is None else base
        expected += sum((getattr(totals, n).value or Decimal(0) for n in _ADDS_TO_TOTAL), Decimal(0))
    words = totals.amount_in_words_value.value
    for val, hit in reversed(cands):
        if (words is not None and val == words) or (expected is not None and abs(val - expected) <= Decimal(1)):
            hit.rule = "total:bare_total_checked"
            return _field(val, hit)
    return Field()


def extract_totals(doc: Doc, after_line: int) -> Totals:
    totals = Totals()
    start = max(0, after_line)
    bare: list[tuple[Decimal, Hit]] = []
    for li in range(start, len(doc.lines)):
        line = doc.lines[li]
        text = line.text
        if _BARE_TOTAL.match(text) and not re.search(r"(?i)in\s+words|qty|quantity", text):
            found = list(numbers.find_amounts(text))
            if found:
                val, s, e = found[-1]
                bare.append((abs(val), doc.hit(line, li, "total:bare_total", s, e, text[s:e])))
        for name, regex in _TOTAL_RULES:
            m = regex.search(text)
            if not m:
                continue
            current: Field[Decimal] = getattr(totals, name)
            # "Total" rows of the item table repeat column sums; only accept lines where label is a cell start
            amounts = list(numbers.find_amounts(text[m.end() :]))
            repaired = None
            if not amounts and line.words and line.words[0].source == "ocr":
                repaired = numbers.repair_ocr_number(text[m.end() :])
                amounts = list(numbers.find_amounts(repaired)) if repaired else []
            if not amounts:
                continue
            # take the right-most amount on the line (the value column)
            val, s, e = amounts[-1]
            s += m.end()
            e += m.end()
            if name in {"cgst", "sgst", "igst", "utgst", "cess"} and len(amounts) >= 2:
                # "CGST @ 9% 900.00" -> the percentage was skipped by find_amounts; right-most is the amount
                pass
            if name == "round_off":
                seg = text[m.end() :]
                if re.search(r"\(\s*-|\(-\)|less|-\s*\d", seg, re.I) and val > 0:
                    val = -val
            elif val < 0 and name not in {"total_discount"}:
                val = -val
            if name == "total_discount":
                val = abs(val)
            if current.value is not None:
                if current.value != val:
                    current.candidates.append(val)
                continue
            hit = doc.hit(line, li, f"total:{name}", s, e, text[s:e])
            setattr(totals, name, _field(val, hit))
            if repaired is not None:  # same length as the text, so the span still points at what OCR read
                f = getattr(totals, name)
                f.status = FieldStatus.UNCERTAIN
                f.messages.append(f"OCR read '{text[s:e]}'; taken as {val}. Check it against the page.")
            break  # one total per line
        wm = _AMOUNT_WORDS.search(text)
        if wm and totals.amount_in_words.value is None:
            words_text = wm.group(1)
            parsed = numbers.parse_amount_in_words(words_text)
            hit = doc.hit(line, li, "amount_in_words", wm.start(1), wm.end(1), words_text)
            totals.amount_in_words = _field(words_text, hit)
            if parsed is not None:
                totals.amount_in_words_value = _field(parsed, hit)
    if totals.grand_total.value is None and bare:
        totals.grand_total = _checked_bare_total(totals, bare)
    return totals


# ------------------------------------------------------------------------------------------ main
_DATE_VALUE = re.compile(
    r"(\d{1,2}\s*[./\-]\s*\d{1,2}\s*[./\-]\s*\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2}(?:st|nd|rd|th)?[\s\-./,]*[A-Za-z]{3,9}[\s\-./,']*\d{2,4})"
)
_IRN = re.compile(r"\b([0-9a-f]{64})\b", re.I)
_EWB = re.compile(r"(?<!\d)(\d{12})(?!\d)")
_ACK = re.compile(r"(?<!\d)(\d{12,15})(?!\d)")


def _date_field(doc: Doc, name: str, max_lines: int | None = None) -> Field[date]:
    hit = find_labelled_value(
        doc, name, _DATE_VALUE, validate=lambda v: dates.parse_date(v) is not None, max_lines=max_lines
    )
    if not hit:
        return Field()
    d = dates.parse_date(hit.text)
    return _field(d, hit)


def _str_field(
    doc: Doc, name: str, regex: re.Pattern[str], validate: object = None, max_lines: int | None = None
) -> Field[str]:
    hit = find_labelled_value(doc, name, regex, validate=validate, max_lines=max_lines)
    return _field(hit.text.strip(), hit) if hit else Field()


def extract_document(pages: list[PageText]) -> ExtractedInvoice:
    doc = Doc(pages)
    inv = ExtractedInvoice()
    inv.page_range = (pages[0].index, pages[-1].index) if pages else (0, 0)
    sources = {p.source for p in pages}
    inv.text_source = sources.pop() if len(sources) == 1 else "mixed"
    ocr_confs = [p.ocr_conf for p in pages if p.ocr_conf is not None]
    inv.ocr_mean_confidence = sum(ocr_confs) / len(ocr_confs) if ocr_confs else None

    title = doc.title_text()
    dtype, weight, phrase = classify_title(title, doc.full_text())
    info = DocumentInfo()
    info.document_type = Field.found(
        dtype,
        phrase,
        Method.PDF_TEXT if doc.source != "ocr" else Method.OCR,
        rule="title",
        status=FieldStatus.OK if weight >= 8 else FieldStatus.UNCERTAIN,
    )
    if detect_cancelled(title):
        info.cancelled = Field.found(True, "cancelled", Method.PDF_TEXT, rule="title")
    copy = detect_copy_marking(title)
    if copy:
        info.copy_marking = Field.found(copy, copy, Method.PDF_TEXT, rule="title")

    header_limit = None
    info.invoice_number = _str_field(doc, "invoice_number", _INV_NO_TOKEN, _is_inv_no, header_limit)
    info.invoice_date = _date_field(doc, "invoice_date", header_limit)
    info.due_date = _date_field(doc, "due_date")
    info.po_number = _str_field(doc, "po_number", _INV_NO_TOKEN, _is_inv_no)
    info.challan_number = _str_field(doc, "challan_number", _INV_NO_TOKEN, _is_inv_no)
    info.eway_bill_number = _str_field(doc, "eway_bill_number", _EWB)
    info.irn = _str_field(doc, "irn", _IRN)
    if info.irn.value is None:
        for li, ln in enumerate(doc.lines):
            m = _IRN.search(ln.text.replace(" ", ""))
            if m:
                info.irn = _field(m.group(1).lower(), doc.hit(ln, li, "irn_scan", text=m.group(1)))
                break
    info.ack_number = _str_field(doc, "ack_number", _ACK)
    info.ack_date = _date_field(doc, "ack_date")
    info.reference_number = _str_field(doc, "reference_number", _INV_NO_TOKEN, _is_inv_no)
    info.original_invoice_number = _str_field(doc, "original_invoice_number", _INV_NO_TOKEN, _is_inv_no)
    for f in (info.invoice_number, info.original_invoice_number):
        _flag_slash_misread(f)
    pos = find_labelled_value(doc, "place_of_supply", re.compile(r"([A-Za-z0-9][A-Za-z0-9 &()\-]{1,40})"))
    if pos:
        pos_text = re.split(r"\s{3,}", pos.text)[0].strip(" :-")
        info.place_of_supply = _field(pos_text, pos)
        code = re.search(r"\b(\d{2})\b", pos_text)
        sc = code.group(1) if code and code.group(1) in gstin.STATE_CODES else gstin.state_code_for_name(pos_text)
        if sc:
            info.place_of_supply_code = Field.found(sc, pos_text, Method.DERIVED, rule="pos_state")
    rc = find_labelled_value(doc, "reverse_charge", re.compile(r"(?i)\b(yes|no|y|n|applicable|not\s+applicable)\b"))
    if rc:
        info.reverse_charge = _field(rc.text.lower() in {"yes", "y", "applicable"}, rc)
    cur = re.search(r"(?i)\b(USD|EUR|GBP|AED|SGD|JPY)\b|\b(US\$|€|£)", doc.full_text())
    info.currency = (
        Field.found(
            (cur.group(1) or {"US$": "USD", "€": "EUR", "£": "GBP"}.get(cur.group(2) or "", "INR")).upper(),
            cur.group(0),
            Method.PDF_TEXT,
            rule="currency_scan",
            status=FieldStatus.UNCERTAIN,
        )
        if cur
        else Field.found("INR", None, Method.DERIVED, rule="default_inr")
    )
    inv.document = info

    # parties
    blocks = find_party_blocks(doc, find_table_header(doc))
    gst_hits = _all_gstins(doc)
    if "buyer" in blocks:
        _fill_party(doc, inv.buyer, blocks["buyer"].lines, [], "buyer")
    if "consignee" in blocks:
        _fill_party(doc, inv.consignee, blocks["consignee"].lines, [], "consignee")
        inv.buyer.shipping_address_lines = inv.consignee.address_lines
    seller_lines = blocks["seller"].lines if "seller" in blocks else _seller_block_from_letterhead(doc, blocks)
    _fill_party(doc, inv.supplier, seller_lines, [], "seller")
    if inv.supplier.legal_name.value is None:
        exclude = {str(p.legal_name.value).lower() for p in (inv.buyer, inv.consignee) if p.legal_name.value}
        inv.supplier.legal_name = _name_from_letterhead(doc, exclude)
    _assign_unplaced_gstins(doc, inv, blocks, gst_hits)
    for p in (inv.supplier, inv.buyer, inv.consignee):
        _flag_glued_suffix(p.legal_name)
    for p in (inv.supplier, inv.buyer):
        _flag_unconfirmed_name(p)

    # line items and totals
    items, table_end, tax_summary = extract_line_items(doc)
    inv.items = items
    inv.tax_summary = tax_summary
    inv.totals = extract_totals(doc, table_end)
    return inv


def _assign_unplaced_gstins(
    doc: Doc, inv: ExtractedInvoice, blocks: dict[str, Block], gst_hits: list[tuple[str, Hit, bool]]
) -> None:
    """Place GSTINs that were not inside a detected party block, using labels and position."""
    taken = {p.gstin.value for p in (inv.supplier, inv.buyer, inv.consignee) if p.gstin.value}
    for g, hit, repaired in gst_hits:
        if g in taken:
            continue
        line_text = doc.lines[hit.line_index].text.lower()
        ctx = " ".join(doc.lines[j].text.lower() for j in range(max(0, hit.line_index - 1), hit.line_index + 1))
        target: Party | None = None
        if re.search(r"buyer|recipient|customer|bill(?:ed)?\s*to|receiver", ctx) and not inv.buyer.gstin.value:
            target = inv.buyer
        elif re.search(r"supplier|seller|our\s+gstin|vendor", ctx) and not inv.supplier.gstin.value:
            target = inv.supplier
        elif re.search(r"consignee|ship", ctx) and not inv.consignee.gstin.value:
            target = inv.consignee
        else:
            # positional: inside a block's column/vertical span
            for kind, blk in blocks.items():
                if not blk.lines or blk.page != hit.page:
                    continue
                ys = [ln.y0 for _, ln in blk.lines] + [ln.y1 for _, ln in blk.lines]
                if blk.x0 - 0.02 <= hit.bbox.x0 <= blk.x1 and min(ys) - 0.01 <= hit.bbox.y0 <= max(ys) + 0.06:
                    party = {"buyer": inv.buyer, "consignee": inv.consignee, "seller": inv.supplier}[kind]
                    if not party.gstin.value:
                        target = party
                        break
            if target is None and not inv.supplier.gstin.value and hit.bbox.y0 < 0.3 and "buyer" not in line_text:
                target = inv.supplier
        if target is None:
            continue
        f: Field[str] = _field(g, hit, status=FieldStatus.UNCERTAIN if repaired else None)
        f.evidence.rule = "gstin_context"  # type: ignore[union-attr]
        target.gstin = f
        _derive_from_gstin(target)
        taken.add(g)
