"""Line-item table detection and extraction from positioned words.

Approach: locate a header row by column keywords, derive column x-ranges from header cell positions
(including two-level headers such as "CGST" over "Rate | Amount"), then assign the words of every following
line to columns. Lines without numbers continue the previous item's description. Tables continue across
pages when the header repeats.
"""

from __future__ import annotations

import itertools
import re
from dataclasses import dataclass
from decimal import Decimal
from typing import TYPE_CHECKING

from . import numbers
from .models import BBox, Field, FieldStatus, LineItem, Method, TaxSummaryRow
from .text import Line, Word

if TYPE_CHECKING:
    from .extract import Doc

COLUMN_KEYWORDS: list[tuple[str, re.Pattern[str]]] = [
    # "SI": OCR reads the l of "Sl" as a capital I.
    ("sr", re.compile(r"(?i)^(s\.?\s?no\.?|sr\.?(?:\s?no\.?)?|s[li]\.?(?:\s?no\.?)?|#|no\.?|sn)$")),
    ("hsn", re.compile(r"(?i)\b(hsn|sac)\b")),
    (
        "description",
        re.compile(
            r"(?i)\b(description|particulars|item\s*name|items?|product|goods|services|"
            r"name\s+of\s+(?:product|item|goods)|details)\b"
        ),
    ),
    ("quantity", re.compile(r"(?i)\b(qty|quantity|qnty|nos\.?)\b")),
    ("uom", re.compile(r"(?i)^(unit|uom|per|units)$")),
    ("rate", re.compile(r"(?i)\b(rate|price|unit\s*price|mrp|rate/unit)\b")),
    ("discount", re.compile(r"(?i)\b(disc(?:ount)?\.?\s*(?:%|amt|amount)?)\b")),
    ("taxable", re.compile(r"(?i)\b(taxable(?:\s+(?:value|amount|amt))?|assessable\s+value|amount\s+before\s+tax)\b")),
    ("gst_rate", re.compile(r"(?i)\b(gst\s*%|gst\s*rate|tax\s*%|tax\s*rate|gst)\b")),
    ("cgst", re.compile(r"(?i)\b(c\.?gst|central\s+tax)\b")),
    ("sgst", re.compile(r"(?i)\b(s\.?gst|state\s+tax|utgst)\b")),
    ("igst", re.compile(r"(?i)\b(i\.?gst|integrated\s+tax)\b")),
    ("cess", re.compile(r"(?i)\bcess\b")),
    ("amount", re.compile(r"(?i)\b(amount|total|net\s+amount|value|amt)\b")),
]
NUMERIC_COLUMNS = {
    "quantity",
    "rate",
    "discount",
    "taxable",
    "gst_rate",
    "cgst",
    "sgst",
    "igst",
    "cess",
    "amount",
    "cgst_rate",
    "cgst_amount",
    "sgst_rate",
    "sgst_amount",
    "igst_rate",
    "igst_amount",
    "cess_rate",
    "cess_amount",
}
_STOP = re.compile(
    r"(?i)^\s*(sub[\s-]?total|total\b|grand\s*total|taxable\s*(?:value|amount)|amount\s*(?:chargeable|in\s*words)|"
    r"rupees|bank\s*details|terms|declaration|e\.?\s*&\s*o\.?\s*e|less\b|add\b|round|cgst|sgst|igst|freight|"
    r"(?:output|input)\s+(?:c|s|i|ut)?gst|(?:output|input)\s+tax|"
    r"for\s+[A-Z]|authori[sz]ed\s*signatory)"
)
# A totals label in the right half of a row ends the table even when something else (a stamp, a note) is printed
# at the left of the same line: "STORES DEPT.      Taxable Amount   18,850.00".
_TOTALS_LABEL = re.compile(
    r"(?i)^\s*(sub[\s-]?total|total\b|grand\s*total|taxable\s*(?:value|amount)|(?:c|s|i|ut)gst\b|round\s*off)"
)
_TOTAL_ROW = re.compile(r"(?i)^\s*(total|sub[\s-]?total)\b")


@dataclass
class Column:
    name: str
    x0: float
    x1: float

    @property
    def cx(self) -> float:
        return (self.x0 + self.x1) / 2


def _classify_cell(text: str) -> str | None:
    t = text.strip()
    for name, rx in COLUMN_KEYWORDS:
        if rx.search(t):
            if name == "amount" and re.search(r"(?i)taxable", t):
                return "taxable"
            if name == "gst_rate" and re.search(r"(?i)c\.?gst|s\.?gst|i\.?gst", t):
                continue
            return name
    return None


_TAX_SUBCOLUMNS = {f"{t}_{k}" for t in ("cgst", "sgst", "igst", "cess") for k in ("rate", "amount")}


def _split_merged_header(seg: list[Word]) -> list[list[Word]]:
    """Split a header cell that holds several column titles ("Rate Taxable Value", "Qty Rate").

    Narrow gaps between neighbouring headers often merge them into one segment, especially after OCR. Every
    keyword match is located in the cell; where a match of a *different* column starts at a word boundary
    and does not overlap an earlier match ("Taxable Value" stays whole), the cell is split.
    """
    if len(seg) < 2:
        return [seg]
    if re.fullmatch(r"(?i)per|unit|units|uom", seg[0].text) and _classify_cell(" ".join(w.text for w in seg[1:])):
        return [seg[:1], *_split_merged_header(seg[1:])]  # Tally's narrow "per" column beside "Amount"
    starts: list[int] = []
    pos = 0
    for w in seg:
        starts.append(pos)
        pos += len(w.text) + 1
    text = " ".join(w.text for w in seg)
    matches: list[tuple[int, int, str]] = []
    for name, rx in COLUMN_KEYWORDS:
        if name == "sr":
            continue
        for hit in rx.finditer(text):
            matches.append((hit.start(), hit.end(), name))
    matches.sort(key=lambda t: (t[0], -(t[1] - t[0])))
    kept: list[tuple[int, int, str]] = []
    for t in matches:
        if kept and t[0] < kept[-1][1]:
            continue  # overlaps a longer/earlier match ("Value" inside "Taxable Value")
        kept.append(t)
    cut_words: list[int] = []
    for (_, _, prev_name), (s, _, name) in itertools.pairwise(kept):
        if name != prev_name and s in starts:
            cut_words.append(starts.index(s))
    if not cut_words:
        return [seg]
    pieces, last = [], 0
    for c in cut_words:
        if c > last:
            pieces.append(seg[last:c])
            last = c
    pieces.append(seg[last:])
    return pieces


def _header_columns(line: Line, below: Line | None) -> list[Column] | None:
    cells = [(" ".join(w.text for w in piece), piece) for seg in line.segments() for piece in _split_merged_header(seg)]
    cols: list[Column] = []
    for text, seg in cells:
        name = _classify_cell(text)
        if name is None:
            continue
        cols.append(Column(name, min(w.x0 for w in seg), max(w.x1 for w in seg)))
    names = {c.name for c in cols}
    if len(cols) < 3 or not ({"description", "hsn"} & names) or not ({"amount", "taxable", "rate", "quantity"} & names):
        return None
    # second header line: sub-columns (Rate / Amount) under tax headers
    if below is not None and below.y0 - line.y1 < 0.03:
        subs = [(" ".join(w.text for w in seg), seg) for seg in below.segments()]
        new_cols: list[Column] = []
        for c in cols:
            if c.name in {"cgst", "sgst", "igst", "cess"}:
                inside = [(t, s) for t, s in subs if s[0].x0 >= c.x0 - 0.05 and s[-1].x1 <= c.x1 + 0.08]
                # Only titles make a sub-header, never figures. The first item row sits as close below the header,
                # and its two tax amounts ("6.98   6.98") can fall inside the window when the columns are close
                # together, as on a deskewed page; taking them as titles would swallow that row.
                if len(inside) >= 2 and not any(re.search(r"\d", t) for t, _ in inside):
                    for t, s in inside:
                        kind = "rate" if re.search(r"(?i)rate|%", t) else "amount"
                        new_cols.append(Column(f"{c.name}_{kind}", min(w.x0 for w in s), max(w.x1 for w in s)))
                    continue
            new_cols.append(c)
        cols = new_cols
    # make names unique (two "amount" headers: keep the right-most as amount, the earlier as taxable)
    seen: dict[str, int] = {}
    for c in sorted(cols, key=lambda c: c.x0, reverse=True):
        if c.name in seen:
            c.name = "taxable" if c.name == "amount" and "taxable" not in seen else f"{c.name}_{seen[c.name]}"
        seen[c.name] = seen.get(c.name, 0) + 1
    return sorted(cols, key=lambda c: c.x0)


_TEXT_COLUMNS = {"description", "hsn", "uom", "sr"}
_UNIT_WORD = re.compile(r"^[A-Za-z]{1,5}\.?$")


def _boundary(left: Column, right: Column) -> float:
    # Left-aligned text starts at its header's left edge, so a text column ends where the next text column's
    # header begins (long descriptions run close to the HSN column). Otherwise split the gap between headers.
    if right.name in _TEXT_COLUMNS:
        return right.x0 - 0.003
    return (left.x1 + right.x0) / 2


_GLUED_UNIT = re.compile(r"^([\d,]+(?:\.\d+)?)([A-Za-z]{1,5}\.?)$")


def _number_right_edge(w: Word) -> float:
    """Where a right-aligned number ends. OCR glues a quantity to its unit ("5KGS"), and the unit can reach past the
    column boundary; the digits end inside the quantity column."""
    m = _GLUED_UNIT.match(w.text)
    if m:
        return w.x0 + (w.x1 - w.x0) * len(m.group(1)) / len(w.text) - 0.002
    return w.x1 - 0.002


def _assign(words: list[Word], cols: list[Column]) -> dict[str, list[Word]]:
    bounds: list[tuple[float, float, Column]] = []
    for i, c in enumerate(cols):
        left = 0.0 if i == 0 else _boundary(cols[i - 1], c)
        right = 1.0 if i == len(cols) - 1 else _boundary(c, cols[i + 1])
        bounds.append((left, right, c))
    out: dict[str, list[Word]] = {}
    owner: list[str | None] = []
    for w in words:
        placed = None
        for left, right, c in bounds:
            # numbers are right-aligned: use the right edge; text uses the centre
            x = _number_right_edge(w) if c.name in NUMERIC_COLUMNS else w.cx
            if left <= x < right:
                out.setdefault(c.name, []).append(w)
                placed = c.name
                break
        owner.append(placed)
    # "100 NOS": a right-aligned quantity whose number drifted into the column on its left while its unit
    # landed in Quantity. Move the number next to its unit.
    qty = out.get("quantity")
    if qty and all(_UNIT_WORD.match(w.text) for w in qty):
        first_unit = min(qty, key=lambda w: w.x0)
        idx = words.index(first_unit)
        if idx > 0:
            prev, prev_owner = words[idx - 1], owner[idx - 1]
            if (
                prev_owner not in (None, "quantity")
                and re.fullmatch(r"[\d,]+(?:\.\d+)?", prev.text)
                and first_unit.x0 - prev.x1 < 0.02
                and prev_owner is not None
            ):
                out[prev_owner].remove(prev)
                if not out[prev_owner]:
                    del out[prev_owner]
                out["quantity"].insert(0, prev)
    return out


def _cell_text(ws: list[Word]) -> str:
    return " ".join(w.text for w in ws)


def _cell_box(ws: list[Word]) -> BBox:
    return BBox(x0=min(w.x0 for w in ws), y0=min(w.y0 for w in ws), x1=max(w.x1 for w in ws), y1=max(w.y1 for w in ws))


def _num_field(ws: list[Word] | None, page: int, source: str, *, percent: bool = False) -> Field[Decimal]:
    if not ws:
        return Field()
    text = _cell_text(ws)
    val = _read_number(text, percent=percent)
    repaired = numbers.repair_ocr_number(text) if val is None and source == "ocr" else None
    if repaired is not None:
        val = _read_number(repaired, percent=percent)
    if val is None:
        f: Field[Decimal] = Field(raw=text, status=FieldStatus.INVALID)
        f.messages.append(f"Could not read a number from '{text}'")
        return f
    conf = min(w.conf for w in ws)
    out = Field.found(
        val,
        text,
        Method.OCR if source == "ocr" else Method.PDF_TEXT,
        page=page,
        bbox=_cell_box(ws),
        confidence=conf,
        rule="table_cell",
        status=FieldStatus.UNCERTAIN if (source == "ocr" and conf < 0.8) or repaired is not None else FieldStatus.OK,
    )
    if repaired is not None:
        out.messages.append(f"OCR read '{text}'; taken as {val}. Check it against the page.")
    return out


def _read_number(text: str, *, percent: bool = False) -> Decimal | None:
    if percent:
        return numbers.parse_percent(text) or numbers.parse_amount(text.replace("%", ""))
    val = numbers.parse_amount(text)
    if val is None:
        amts = numbers.find_amounts(text)
        val = amts[-1][0] if amts else None
    return val


def _str_field(ws: list[Word] | None, page: int, source: str) -> Field[str]:
    if not ws:
        return Field()
    text = _cell_text(ws).strip()
    conf = min(w.conf for w in ws)
    return Field.found(
        text,
        text,
        Method.OCR if source == "ocr" else Method.PDF_TEXT,
        page=page,
        bbox=_cell_box(ws),
        confidence=conf,
        rule="table_cell",
        status=FieldStatus.UNCERTAIN if source == "ocr" and conf < 0.8 else FieldStatus.OK,
    )


def _row_has_numbers(cells: dict[str, list[Word]]) -> bool:
    for name in ("amount", "taxable", "rate", "quantity"):
        ws = cells.get(name)
        if ws and numbers.find_amounts(_cell_text(ws)):
            return True
    return False


# OCR reads a small "l" as a capital "I" inside a word ("PaneI", "DoubIe"). A capital I after two small letters
# of the same word is not how a word is spelt.
_CAPITAL_I_FOR_L = re.compile(r"(?<=[a-z]{2})I(?=[a-z]|(?![A-Za-z0-9]))")
_HSN_THEN_QTY = re.compile(r"^(\d{4,8})\s+(\d\S*(?:\s+[A-Za-z.]{1,8})?)\s*$")
_QTY_UOM = re.compile(r"^\s*([\d,]+(?:\.\d+)?)\s*([A-Za-z.]{1,8})?\s*$")


def _build_item(index: int, cells: dict[str, list[Word]], page: int, source: str) -> LineItem:
    item = LineItem(index=index, page=page)
    item.description = _str_field(cells.get("description"), page, source)
    if item.description.value and "sr" not in cells:
        # OCR often merges the narrow "Sl"/"#" column into the description ("1 MCB 32A ..."). Strip a leading
        # number only when it equals this row's running position, which a real description cannot rely on.
        m = re.match(r"^(\d{1,3})[\s.)-]+(\S.*)$", item.description.value)
        if m and int(m.group(1)) == index:
            item.description.value = m.group(2)
            item.description.messages.append("Leading serial number removed from the description.")
    if item.description.value and source == "ocr":
        fixed = _CAPITAL_I_FOR_L.sub("l", item.description.value)
        if fixed != item.description.value:
            item.description.messages.append(f"OCR read '{item.description.value}'; taken as '{fixed}'.")
            item.description.value = fixed
            if item.description.status == FieldStatus.OK:
                item.description.status = FieldStatus.UNCERTAIN
    item.hsn_sac = _str_field(cells.get("hsn"), page, source)
    if item.hsn_sac.value:
        hs = re.search(r"\d{4,8}", item.hsn_sac.value)
        if hs:
            item.hsn_sac.value = hs.group(0)
        else:
            item.hsn_sac.status = FieldStatus.INVALID
            item.hsn_sac.messages.append("HSN/SAC should be 4 to 8 digits")
    q = cells.get("quantity")
    if q:
        qtext = _cell_text(q)
        lead = _HSN_THEN_QTY.match(qtext) if not item.hsn_sac.value else None
        if lead:
            # OCR read the HSN code and the quantity as one word ("85362010 12NOS") that ends in this column
            item.hsn_sac = Field.found(
                lead.group(1),
                qtext,
                Method.OCR if source == "ocr" else Method.PDF_TEXT,
                page=page,
                bbox=_cell_box(q),
                confidence=min(w.conf for w in q),
                rule="hsn_before_quantity",
                status=FieldStatus.UNCERTAIN if source == "ocr" else FieldStatus.OK,
            )
            qtext = lead.group(2)
        m = _QTY_UOM.match(qtext)
        item.quantity = _num_field(q, page, source)
        qfixed = numbers.repair_ocr_number(qtext) if source == "ocr" and m is None else None
        if qfixed is not None and (m := _QTY_UOM.match(qfixed)):
            item.quantity.status = FieldStatus.UNCERTAIN
            item.quantity.messages = [f"OCR read '{qtext}'; taken as {qfixed}. Check it against the page."]
        if m:
            item.quantity.value = numbers.parse_amount(m.group(1))
            if item.quantity.value is not None and item.quantity.status == FieldStatus.INVALID:
                item.quantity.status = FieldStatus.UNCERTAIN if source == "ocr" else FieldStatus.OK
                item.quantity.messages.clear()
            if m.group(2) and not cells.get("uom"):
                item.uom = Field.found(
                    m.group(2).strip("."),
                    m.group(2),
                    Method.OCR if source == "ocr" else Method.PDF_TEXT,
                    page=page,
                    bbox=_cell_box(q),
                    rule="qty_suffix",
                )
    if cells.get("uom"):
        item.uom = _str_field(cells.get("uom"), page, source)
    item.rate = _num_field(cells.get("rate"), page, source)
    item.discount = _num_field(cells.get("discount"), page, source)
    item.gst_rate = _num_field(cells.get("gst_rate") or cells.get("igst_rate") or None, page, source, percent=True)
    item.cgst = _num_field(cells.get("cgst_amount") or cells.get("cgst"), page, source)
    item.sgst = _num_field(cells.get("sgst_amount") or cells.get("sgst"), page, source)
    item.igst = _num_field(cells.get("igst_amount") or cells.get("igst"), page, source)
    item.cess = _num_field(cells.get("cess_amount") or cells.get("cess"), page, source)
    if item.gst_rate.value is None and cells.get("cgst_rate"):
        half = _num_field(cells.get("cgst_rate"), page, source, percent=True)
        if half.value is not None:
            item.gst_rate = half.model_copy(update={"value": half.value * 2, "status": FieldStatus.OK})
            item.gst_rate.evidence = (
                half.evidence.model_copy(update={"method": Method.DERIVED, "rule": "2 x cgst_rate"})
                if half.evidence
                else None
            )
    taxable = cells.get("taxable")
    amount = cells.get("amount")
    if taxable:
        item.taxable_value = _num_field(taxable, page, source)
        item.line_total = _num_field(amount, page, source)
    elif amount:
        # a single "Amount" column on a GST invoice is the taxable value of the line
        item.taxable_value = _num_field(amount, page, source)
    if source == "ocr":
        _split_hsn_from_quantity(item)
    item.bbox = _cell_box([w for ws in cells.values() for w in ws])
    return item


def _split_hsn_from_quantity(item: LineItem) -> None:
    """OCR merged the HSN code into the quantity ("48191010100" for HSN 48191010 and quantity 100) and the HSN
    column is empty. Split it only where the line's own arithmetic confirms the quantity: the rest of the digits
    times the rate gives the printed amount. Both parts are marked uncertain; nothing is split otherwise."""
    q, r, tv = item.quantity.value, item.rate.value, item.taxable_value.value
    has_hsn = item.hsn_sac.value is not None and item.hsn_sac.status != FieldStatus.INVALID
    if has_hsn or q is None or r is None or tv is None or r <= 0 or q != q.to_integral_value():
        return
    digits = str(int(q))
    if len(digits) < 6:
        return
    whole = tv / r
    if len(digits) in (6, 8) and whole == whole.to_integral_value() and 0 < whole < 100000:
        # the quantity cell held only the HSN code; the quantity itself is the amount divided by the rate
        raw = item.quantity.evidence.raw_text if item.quantity.evidence else None
        item.hsn_sac = Field.found(digits, raw, Method.OCR, rule="hsn_in_quantity", status=FieldStatus.UNCERTAIN)
        item.quantity = Field.found(whole.to_integral_value(), None, Method.DERIVED, rule="amount / rate")
        item.quantity.status = FieldStatus.UNCERTAIN
        item.quantity.messages.append(
            f"OCR read only the HSN code '{raw or digits}' here; the quantity is the amount divided by the rate."
        )
        return
    tol = max(Decimal("0.05"), tv * Decimal("0.0005"))
    for n in (8, 6, 4):
        hsn, rest = digits[:n], digits[n:]
        if not rest or rest.startswith("0"):
            continue
        qty = Decimal(rest)
        if abs(qty * r - tv) <= tol:
            raw = item.quantity.evidence.raw_text if item.quantity.evidence else None
            item.hsn_sac = Field.found(hsn, raw, Method.OCR, rule="hsn_glued_to_quantity", status=FieldStatus.UNCERTAIN)
            item.quantity.value = qty
            item.quantity.status = FieldStatus.UNCERTAIN
            item.quantity.messages.append(
                f"OCR read '{raw or digits}' as one number; split into HSN {hsn} and quantity {qty}, which times "
                "the rate gives the amount. Check both against the page."
            )
            return


def _is_tax_summary(cols: list[Column]) -> bool:
    """An HSN-wise tax summary ("HSN/SAC | Taxable Value | Central Tax | State Tax") also has an HSN column and
    amounts, but no description, quantity or rate: it repeats the tax per HSN and is not a list of items."""
    names = {c.name for c in cols}
    return "hsn" in names and not ({"description", "quantity", "rate"} & names)


def _item_header(line: Line, below: Line | None) -> list[Column] | None:
    cols = _header_columns(line, below)
    return None if cols is None or _is_tax_summary(cols) else cols


def find_table_header(doc: Doc) -> int | None:
    """Index of the first line that is an item-table header, if any."""
    lines = doc.lines
    for i, line in enumerate(lines):
        below = lines[i + 1] if i + 1 < len(lines) and lines[i + 1].page == line.page else None
        if _item_header(line, below) is not None:
            return i
    return None


def extract_line_items(doc: Doc) -> tuple[list[LineItem], int, list[TaxSummaryRow]]:
    items: list[LineItem] = []
    table_end = 0
    i = 0
    lines = doc.lines
    found_header = False
    while i < len(lines):
        line = lines[i]
        below = lines[i + 1] if i + 1 < len(lines) and lines[i + 1].page == line.page else None
        cols = _item_header(line, below)
        if cols is None:
            i += 1
            continue
        found_header = True
        source = doc.page_source(line)
        j = i + 1
        if below is not None and any(c.name in _TAX_SUBCOLUMNS for c in cols):
            j = i + 2  # the line below the header was consumed as the Rate/Amount sub-header
        pending_desc: list[Word] = []
        prev_y = line.y1
        while j < len(lines) and lines[j].page == line.page:
            row = lines[j]
            if row.y0 - prev_y > 0.09:
                break
            first_cell = _cell_text(row.segments()[0]) if row.words else ""
            late_label = any(s[0].x0 >= 0.45 and _TOTALS_LABEL.match(_cell_text(s)) for s in row.segments()[1:] if s)
            if _STOP.match(first_cell) or _STOP.match(row.text) or late_label:
                if _TOTAL_ROW.match(row.text):
                    table_end = j
                break
            cells = _assign(row.words, cols)
            if _row_has_numbers(cells):
                if pending_desc:
                    cells["description"] = pending_desc + cells.get("description", [])
                    pending_desc = []
                items.append(_build_item(len(items) + 1, cells, row.page, source))
            else:
                # A wrapped description keeps its own numbers ("... plant, quarter 3"); bare numbers elsewhere on a
                # text-only row (an HSN cell, stray figures) are not part of the description.
                if "description" in cells:
                    text_words = cells["description"] + [
                        w for w in cells.get("hsn", []) if not re.fullmatch(r"[\d.,%]+", w.text)
                    ]
                elif not any(c.name == "description" for c in cols):
                    text_words = [w for w in row.words if not re.fullmatch(r"[\d.,%]+", w.text)]
                else:
                    text_words = []  # nothing under the description column: a stamp or note, not a wrapped line
                if items and items[-1].page == row.page and row.y0 - prev_y < 0.03:
                    d = items[-1].description
                    if d.value and text_words:
                        d.value = d.value + " " + _cell_text(text_words)
                        if d.evidence and d.evidence.bbox:
                            d.evidence.bbox = d.evidence.bbox.union(_cell_box(text_words))
                elif text_words:
                    pending_desc.extend(text_words)
            prev_y = row.y1
            j += 1
        table_end = max(table_end, j)
        i = j
    if not found_header:
        return [], 0, []
    for it in items:
        d = it.description
        if d.value:
            cleaned = _SPECKS.sub("", d.value)
            if cleaned and cleaned != d.value:
                d.value = cleaned  # the raw reading stays in the evidence
    return items, table_end, _tax_summary(doc, table_end)


# Specks that scanning or faxing leaves at the ends of a description ("Box 5 Ply:", ": PVC Pipe", "Film.."). They would
# become part of the stock item's name in Tally. A single trailing full stop is kept: "Misc." is a real name.
_SPECKS = re.compile(r"^[\s:;,.'`|]+|[\s:;,'`|]+$|(?<=\w)\.{2,}$")


_MONEY = re.compile(r"^-?[\d,]+\.\d{2}$")  # an amount in rupees and paise; not an HSN code or a "9%" rate
_SUMMARY_AMOUNTS = {"taxable", "cgst", "sgst", "igst", "cess"}


def _tax_summary(doc: Doc, start: int) -> list[TaxSummaryRow]:
    rows: list[TaxSummaryRow] = []
    lines = doc.lines
    for i in range(start, len(lines)):
        t = lines[i].text
        if not (
            re.search(r"(?i)hsn|sac", t)
            and re.search(r"(?i)taxable", t)
            and re.search(r"(?i)central|cgst|integrated|igst", t)
        ):
            continue
        cols: list[Column] = []
        for seg in lines[i].segments():
            txt = _cell_text(seg)
            name = _classify_cell(txt)
            if name:
                cols.append(Column(name, seg[0].x0, seg[-1].x1))
        amount_cols = [c.name for c in sorted(cols, key=lambda c: c.x0) if c.name != "hsn"]
        plain = bool(amount_cols) and all(n in _SUMMARY_AMOUNTS for n in amount_cols)
        for j in range(i + 1, min(i + 30, len(lines))):
            row = lines[j]
            if row.page != lines[i].page:
                break
            cells = _assign(row.words, cols)
            hsn = re.search(r"\d{4,8}", _cell_text(cells.get("hsn", [])))
            if not hsn:
                if re.match(r"(?i)\s*total", row.text):
                    break
                continue
            # Headings are often left-aligned over right-aligned amounts, so an amount can end past its heading. When
            # the row has exactly one amount per column, they are in the columns' order; otherwise go by position.
            money = sorted((w for w in row.words if _MONEY.match(w.text)), key=lambda w: w.x0)
            if plain and len(money) == len(amount_cols):
                got = {n: numbers.parse_amount(w.text) for n, w in zip(amount_cols, money, strict=True)}
                rows.append(
                    TaxSummaryRow(
                        hsn_sac=hsn.group(0),
                        taxable_value=got.get("taxable"),
                        cgst=got.get("cgst"),
                        sgst=got.get("sgst"),
                        igst=got.get("igst"),
                        cess=got.get("cess"),
                    )
                )
                continue
            rows.append(
                TaxSummaryRow(
                    hsn_sac=hsn.group(0),
                    taxable_value=numbers.parse_amount(_cell_text(cells.get("taxable", []))),
                    cgst=_last_amount(cells.get("cgst")),
                    sgst=_last_amount(cells.get("sgst")),
                    igst=_last_amount(cells.get("igst")),
                )
            )
        break
    return rows


def _last_amount(ws: list[Word] | None) -> Decimal | None:
    if not ws:
        return None
    a = numbers.find_amounts(_cell_text(ws))
    return a[-1][0] if a else None
