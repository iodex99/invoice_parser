"""Digital PDF text extraction with coordinates, and page rendering for OCR / preview.

The text layer is used directly when it is reliable. Pages that are images (scans), or whose text layer is
garbage, are routed to OCR. Nothing in the PDF is executed: pdfium is used without a form environment and
pdfminer only parses content streams.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import pdfplumber
import pypdfium2 as pdfium
from PIL import Image

from .pdfium_lock import PDFIUM_LOCK
from .text import PageText, Word, text_layer_quality

SCAN_IMAGE_COVERAGE = 0.60  # an image covering >= 60% of the page means the page is a scan/photo
MIN_TEXT_QUALITY = 0.85
MIN_WORDS_FOR_TEXT_LAYER = 8


@dataclass
class PdfPageInfo:
    index: int
    width_pt: float
    height_pt: float
    image_coverage: float
    large_images: list[tuple[float, float, float, float]]  # normalised bboxes of images >= 15% of page
    word_count: int
    text_quality: float
    rotation: int


def _image_regions(page: pdfplumber.page.Page) -> tuple[float, list[tuple[float, float, float, float]]]:
    w, h = float(page.width), float(page.height)
    area = w * h
    if area <= 0:  # degenerate MediaBox: nothing can be placed on the page
        return 0.0, []
    covered = 0.0
    large: list[tuple[float, float, float, float]] = []
    for im in page.images:
        x0, x1 = max(0.0, float(im["x0"])), min(w, float(im["x1"]))
        top, bottom = max(0.0, float(im["top"])), min(h, float(im["bottom"]))
        a = max(0.0, x1 - x0) * max(0.0, bottom - top)
        covered += a
        if a / area >= 0.15:
            large.append((x0 / w, top / h, x1 / w, bottom / h))
    return min(1.0, covered / area if area else 0.0), large


def extract_pdf_text(
    path: Path, password: str | None = None, only: range | None = None
) -> tuple[list[PageText], list[PdfPageInfo]]:
    """``only``: read just these pages (numbered from 0, as in the file)."""
    pages: list[PageText] = []
    infos: list[PdfPageInfo] = []
    with pdfplumber.open(str(path), password=password or "") as pdf:
        for i, page in enumerate(pdf.pages):
            if only is not None and i not in only:
                continue
            w, h = float(page.width), float(page.height)
            raw_words = (
                page.extract_words(keep_blank_chars=False, use_text_flow=False, x_tolerance=1.5, y_tolerance=2)
                if w > 0 and h > 0  # a zero-area page has no coordinates to normalise words against
                else []
            )
            words = [
                Word(
                    text=str(rw["text"]),
                    x0=float(rw["x0"]) / w,
                    y0=float(rw["top"]) / h,
                    x1=float(rw["x1"]) / w,
                    y1=float(rw["bottom"]) / h,
                    conf=1.0,
                    source="pdf_text",
                )
                for rw in raw_words
                if str(rw["text"]).strip()
            ]
            coverage, large = _image_regions(page)
            quality = text_layer_quality(words)
            rotation = int(page.rotation or 0) if hasattr(page, "rotation") else 0
            info = PdfPageInfo(i, w, h, coverage, large, len(words), quality, rotation)
            infos.append(info)
            if coverage >= SCAN_IMAGE_COVERAGE and len(words) >= MIN_WORDS_FOR_TEXT_LAYER:
                kind = "searchable_scan"  # invisible OCR text over an image; re-OCR locally and compare
            elif coverage >= SCAN_IMAGE_COVERAGE:
                kind = "scanned"
            elif len(words) < MIN_WORDS_FOR_TEXT_LAYER or quality < MIN_TEXT_QUALITY:
                kind = "scanned" if large else "digital"
            elif large:
                kind = "mixed"
            else:
                kind = "digital"
            pages.append(
                PageText(
                    index=i,
                    width_pt=w,
                    height_pt=h,
                    words=words,
                    source="pdf_text",
                    kind=kind,
                    quality={"text_quality": quality, "image_coverage": coverage},
                )
            )
    return pages, infos


def render_page(path: Path, index: int, *, dpi: int = 300, password: str | None = None) -> Image.Image:
    with PDFIUM_LOCK:
        pdf = pdfium.PdfDocument(str(path), password=password)
        try:
            page = pdf[index]
            bitmap = page.render(scale=dpi / 72, may_draw_forms=False)
            img: Image.Image = bitmap.to_pil().convert("RGB")  # a copy: it outlives the bitmap
            bitmap.close()
            page.close()
            return img
        finally:
            pdf.close()


def page_count(path: Path, password: str | None = None) -> int:
    with PDFIUM_LOCK:
        pdf = pdfium.PdfDocument(str(path), password=password)
        try:
            return len(pdf)
        finally:
            pdf.close()
