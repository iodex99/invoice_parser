"""Positional text primitives shared by the PDF text extractor and the OCR engine."""

from __future__ import annotations

import re
import statistics
from dataclasses import dataclass, field
from typing import Any

from .models import BBox


@dataclass
class Word:
    text: str
    x0: float  # page-relative 0..1
    y0: float
    x1: float
    y1: float
    conf: float = 1.0
    source: str = "pdf_text"  # "pdf_text" | "ocr"

    @property
    def cx(self) -> float:
        return (self.x0 + self.x1) / 2

    @property
    def cy(self) -> float:
        return (self.y0 + self.y1) / 2

    @property
    def h(self) -> float:
        return self.y1 - self.y0

    @property
    def bbox(self) -> BBox:
        return BBox(x0=self.x0, y0=self.y0, x1=self.x1, y1=self.y1)


@dataclass
class Line:
    words: list[Word]
    page: int

    @property
    def text(self) -> str:
        out = []
        prev: Word | None = None
        for w in self.words:
            if prev is not None:
                gap = w.x0 - prev.x1
                # wide gaps become a column separator so field/value pairs stay distinguishable
                out.append("   " if gap > max(prev.h, w.h) * 1.8 else " ")
            out.append(w.text)
            prev = w
        return "".join(out)

    @property
    def x0(self) -> float:
        return min(w.x0 for w in self.words)

    @property
    def x1(self) -> float:
        return max(w.x1 for w in self.words)

    @property
    def y0(self) -> float:
        return min(w.y0 for w in self.words)

    @property
    def y1(self) -> float:
        return max(w.y1 for w in self.words)

    @property
    def cy(self) -> float:
        return (self.y0 + self.y1) / 2

    @property
    def conf(self) -> float:
        return min(w.conf for w in self.words) if self.words else 0.0

    @property
    def bbox(self) -> BBox:
        return BBox(x0=self.x0, y0=self.y0, x1=self.x1, y1=self.y1)

    def segments(self) -> list[list[Word]]:
        """Split a line into horizontally separated cells (large gaps)."""
        segs: list[list[Word]] = []
        for w in self.words:
            if segs:
                prev = segs[-1][-1]
                if w.x0 - prev.x1 > max(prev.h, w.h) * 1.8:
                    segs.append([w])
                    continue
                segs[-1].append(w)
            else:
                segs.append([w])
        return segs

    def span_bbox(self, start: int, end: int) -> BBox:
        """BBox of the words covering character span [start, end) of ``self.text``."""
        pos = 0
        boxes: list[BBox] = []
        text = self.text
        for w in self.words:
            idx = text.find(w.text, pos)
            if idx < 0:
                continue
            wend = idx + len(w.text)
            if wend > start and idx < end:
                boxes.append(w.bbox)
            pos = wend
        if not boxes:
            return self.bbox
        b = boxes[0]
        for o in boxes[1:]:
            b = b.union(o)
        return b


@dataclass
class PageText:
    index: int
    width_pt: float
    height_pt: float
    words: list[Word] = field(default_factory=list)
    source: str = "pdf_text"  # pdf_text | ocr | mixed | none
    kind: str = "digital"  # digital | scanned | searchable_scan | mixed | image
    ocr_conf: float | None = None
    rotation_applied: int = 0
    quality: dict[str, float] = field(default_factory=dict)
    # Word coordinates of OCR'd pages are in the upright, deskewed image the OCR read (so lines stay horizontal
    # for layout analysis). This 3x3 matrix maps them back to the original page for evidence; None = identity.
    to_source: Any = None
    _lines: list[Line] | None = None

    def lines(self) -> list[Line]:
        if self._lines is None:
            self._lines = group_lines(self.words, self.index)
        return self._lines

    @property
    def text(self) -> str:
        return "\n".join(line.text for line in self.lines())


def group_lines(words: list[Word], page: int) -> list[Line]:
    """Group words into reading-order lines by vertical overlap."""
    if not words:
        return []
    heights = [w.h for w in words if w.h > 0]
    med_h = statistics.median(heights) if heights else 0.01
    ws = sorted(words, key=lambda w: (w.cy, w.x0))
    lines: list[list[Word]] = []
    for w in ws:
        placed = False
        for ln in reversed(lines[-4:]):
            ref_cy = statistics.fmean(x.cy for x in ln)
            if abs(w.cy - ref_cy) <= med_h * 0.5:
                ln.append(w)
                placed = True
                break
        if not placed:
            lines.append([w])
    out = [Line(sorted(ln, key=lambda w: w.x0), page) for ln in lines]
    out.sort(key=lambda ln: (round(ln.cy / (med_h * 0.6)), ln.x0))
    return out


_CID = re.compile(r"\(cid:\d+\)")


def text_layer_quality(words: list[Word]) -> float:
    """Share of words that look like real text (not CID garbage or replacement characters)."""
    if not words:
        return 0.0
    good = 0
    for w in words:
        t = w.text
        if _CID.search(t) or "�" in t:
            continue
        printable = sum(ch.isprintable() for ch in t)
        if printable / max(len(t), 1) >= 0.9:
            good += 1
    return good / len(words)
