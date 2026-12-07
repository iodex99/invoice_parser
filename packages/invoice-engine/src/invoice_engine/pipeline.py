"""Document processing pipeline: inspect -> text layer / OCR per page -> segment -> extract -> validate.

The pipeline chooses the extraction approach per page instead of OCR-ing everything:
digital pages use the embedded text layer; scanned pages, photographs and pages with unusable text are OCR'd;
mixed pages OCR only the large image regions that carry no text.
"""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from pathlib import Path

import numpy as np

from . import __version__ as ENGINE_VERSION
from . import gstin
from .filesafety import FileKind, Inspection, inspect_file
from .imaging import average_hash, load_image, prepare, to_gray
from .models import DocumentType, ExtractedInvoice, Field, FieldStatus, Issue, Method
from .ocr import OcrEngine, run_ocr
from .pdftext import extract_pdf_text, render_page
from .qr import EInvoiceQr, find_einvoice
from .text import PageText, Word
from .validate import ValidationConfig, validate_invoice

log = logging.getLogger(__name__)
ProgressFn = Callable[[str, int, int], None]


@dataclass
class PipelineOptions:
    ocr_dpi: int = 300
    detect_orientation: bool = True
    decode_qr: bool = True
    irp_public_key: Path | None = None
    validation: ValidationConfig = field(default_factory=ValidationConfig)
    today: date | None = None


@dataclass
class PageReport:
    index: int
    kind: str
    source: str
    ocr_conf: float | None
    preprocessing: list[str]
    quality: dict[str, float]
    seconds: float


@dataclass
class ProcessResult:
    inspection: Inspection
    invoices: list[ExtractedInvoice]
    pages: list[PageReport]
    page_hashes: list[str]
    seconds: float


def _ocr_image(
    gray: np.ndarray, engine: OcrEngine | None, opts: PipelineOptions, *, photo: bool
) -> tuple[list[Word], float, list[str], dict[str, float], int]:
    prep = prepare(gray, source_is_photo=photo)
    res = run_ocr(prep.image, engine, detect_orientation=opts.detect_orientation)
    return res.words, res.mean_conf, prep.steps, prep.quality.as_dict(), res.rotation


def load_pages(
    path: Path,
    inspection: Inspection,
    opts: PipelineOptions,
    engine: OcrEngine | None = None,
    password: str | None = None,
    progress: ProgressFn | None = None,
) -> tuple[list[PageText], list[PageReport], list[str], EInvoiceQr | None]:
    pages: list[PageText] = []
    reports: list[PageReport] = []
    hashes: list[str] = []
    qr: EInvoiceQr | None = None
    if inspection.kind == FileKind.PDF:
        text_pages, _ = extract_pdf_text(path, password)
        total = len(text_pages)
        for p in text_pages:
            t0 = time.perf_counter()
            steps: list[str] = []
            quality = dict(p.quality)
            needs_render = p.kind in {"scanned", "searchable_scan", "mixed"} or opts.decode_qr
            img = (
                render_page(path, p.index, dpi=opts.ocr_dpi if p.kind != "digital" else 150, password=password)
                if needs_render
                else None
            )
            if img is not None:
                gray = to_gray(img)
                hashes.append(average_hash(gray))
                if opts.decode_qr and qr is None:
                    qr = find_einvoice(gray, opts.irp_public_key)
            else:
                hashes.append("")
            if p.kind in {"scanned", "searchable_scan"} and img is not None:
                words, conf, steps, q, rot = _ocr_image(to_gray(img), engine, opts, photo=False)
                quality.update(q)
                if p.kind == "searchable_scan" and p.words and conf < 0.6:
                    # our OCR is poor and an existing text layer exists: keep the text layer, flag it
                    p.source, p.ocr_conf = "pdf_text", None
                    steps.append("kept_existing_text_layer")
                else:
                    p.words, p.source, p.ocr_conf, p.rotation_applied = words, "ocr", conf, rot
                    p._lines = None
            elif p.kind == "mixed" and img is not None:
                gray = to_gray(img)
                h, w = gray.shape
                for x0, y0, x1, y1 in _large_image_regions(path, p.index, password):
                    if any(x0 <= wd.cx <= x1 and y0 <= wd.cy <= y1 for wd in p.words):
                        continue
                    crop = gray[int(y0 * h) : int(y1 * h), int(x0 * w) : int(x1 * w)]
                    if crop.size == 0:
                        continue
                    words, conf, s, _, _ = _ocr_image(crop, engine, opts, photo=False)
                    for wd in words:  # map crop coordinates back to page coordinates
                        wd.x0, wd.x1 = x0 + wd.x0 * (x1 - x0), x0 + wd.x1 * (x1 - x0)
                        wd.y0, wd.y1 = y0 + wd.y0 * (y1 - y0), y0 + wd.y1 * (y1 - y0)
                    p.words.extend(words)
                    p.ocr_conf = conf
                    steps.extend(s)
                p._lines = None
                p.source = "mixed" if p.ocr_conf is not None else "pdf_text"
            pages.append(p)
            reports.append(PageReport(p.index, p.kind, p.source, p.ocr_conf, steps, quality, time.perf_counter() - t0))
            if progress:
                progress("page", p.index + 1, total)
    else:
        frames = load_image(str(path))
        for i, frame in enumerate(frames):
            t0 = time.perf_counter()
            gray = to_gray(frame)
            hashes.append(average_hash(gray))
            if opts.decode_qr and qr is None:
                qr = find_einvoice(gray, opts.irp_public_key)
            words, conf, steps, q, rot = _ocr_image(gray, engine, opts, photo=True)
            h, w = gray.shape
            p = PageText(
                index=i,
                width_pt=w,
                height_pt=h,
                words=words,
                source="ocr",
                kind="image",
                ocr_conf=conf,
                rotation_applied=rot,
                quality=q,
            )
            pages.append(p)
            reports.append(PageReport(i, "image", "ocr", conf, steps, q, time.perf_counter() - t0))
            if progress:
                progress("page", i + 1, len(frames))
    return pages, reports, hashes, qr


def _large_image_regions(path: Path, index: int, password: str | None) -> list[tuple[float, float, float, float]]:
    import pdfplumber

    with pdfplumber.open(str(path), password=password or "") as pdf:
        page = pdf.pages[index]
        w, h = float(page.width), float(page.height)
        out = []
        for im in page.images:
            x0, x1, top, bottom = float(im["x0"]), float(im["x1"]), float(im["top"]), float(im["bottom"])
            if (x1 - x0) * (bottom - top) / (w * h) >= 0.15:
                out.append((max(0, x0 / w), max(0, top / h), min(1, x1 / w), min(1, bottom / h)))
        return out


_PAGE_INV_NO = re.compile(
    r"(?i)(invoice|bill|inv\.?|credit\s+note|debit\s+note)\s*(?:no|number|#)\.?\s*[:\-#]?\s*([A-Za-z0-9][A-Za-z0-9/\-_.]*\d[A-Za-z0-9/\-_.]*)"
)
_TITLE = re.compile(r"(?i)\b(tax\s+invoice|invoice|bill\s+of\s+supply|credit\s+note|debit\s+note)\b")
_CONTINUED = re.compile(r"(?i)\b(continued|contd\.?|page\s+\d+\s+of\s+\d+)\b")


def segment_documents(pages: list[PageText]) -> list[list[PageText]]:
    """Split the pages of one file into logical invoices.

    A page starts a new invoice when it carries an invoice title near the top and an invoice number that differs
    from the current invoice's number. Pages without their own number, or saying "continued", belong to the
    previous invoice. When unsure, pages stay together (and the reviewer can split them).
    """
    groups: list[list[PageText]] = []
    current_no: str | None = None
    for p in pages:
        top_text = "\n".join(ln.text for ln in p.lines() if ln.y1 < 0.45)
        m = _PAGE_INV_NO.search(top_text)
        number = m.group(2).upper() if m else None
        has_title = bool(_TITLE.search(top_text))
        continued = bool(_CONTINUED.search(top_text)) and not number
        starts_new = not groups or (has_title and number is not None and number != current_no and not continued)
        if starts_new:
            groups.append([p])
            current_no = number or current_no
        else:
            groups[-1].append(p)
    return groups


def apply_qr_evidence(inv: ExtractedInvoice, qr: EInvoiceQr) -> None:
    """Cross-check printed values against the locally decoded e-invoice QR payload."""
    data = qr.payload
    inv.qr_payload = {**data, "_signature_verified": qr.signature_verified}
    pairs = [
        (inv.supplier.gstin, data.get("SellerGstin"), "supplier.gstin"),
        (inv.buyer.gstin, data.get("BuyerGstin"), "buyer.gstin"),
        (inv.document.invoice_number, data.get("DocNo"), "document.invoice_number"),
        (inv.document.irn, data.get("Irn"), "document.irn"),
    ]
    for f, qv, name in pairs:
        if not qv:
            continue
        if f.value is None:
            new: Field[str] = Field.found(
                str(qv),
                str(qv),
                Method.QR,
                rule="einvoice_qr",
                status=FieldStatus.OK if qr.signature_verified else FieldStatus.UNCERTAIN,
            )
            f.__dict__.update(new.__dict__)
        elif str(f.value).upper().replace(" ", "") == str(qv).upper().replace(" ", ""):
            if f.status == FieldStatus.UNCERTAIN:
                f.status = FieldStatus.OK
            f.messages.append("Matches the e-invoice QR code.")
        else:
            f.status = FieldStatus.CONFLICT
            f.candidates.append(qv)
            inv.issues.append(
                Issue(
                    code="extract_qr_mismatch",
                    severity="error",
                    message=f"{name}: printed value '{f.value}' differs from e-invoice QR value '{qv}'.",
                    fields=[name],
                )
            )
    tot = data.get("TotInvVal")
    if tot is not None and inv.totals.grand_total.value is not None:
        try:
            if abs(Decimal(str(tot)) - inv.totals.grand_total.value) > Decimal("1"):
                inv.issues.append(
                    Issue(
                        code="extract_qr_total_mismatch",
                        severity="error",
                        message=f"Invoice total differs from e-invoice QR total {tot}.",
                        fields=["totals.grand_total"],
                    )
                )
        except ArithmeticError:
            pass


def process_file(
    path: Path,
    *,
    password: str | None = None,
    options: PipelineOptions | None = None,
    engine: OcrEngine | None = None,
    progress: ProgressFn | None = None,
) -> ProcessResult:
    from .extract import extract_document

    opts = options or PipelineOptions()
    t0 = time.perf_counter()
    inspection = inspect_file(path, password=password)
    if not inspection.processable:
        return ProcessResult(inspection, [], [], [], time.perf_counter() - t0)
    pages, reports, hashes, qr = load_pages(path, inspection, opts, engine, password, progress)
    invoices: list[ExtractedInvoice] = []
    for group in segment_documents(pages):
        try:
            inv = extract_document(group)
        except Exception:  # one unreadable document must not stop a batch; record it for review instead
            log.exception("extraction failed for pages %s of a document", [p.index for p in group])
            inv = ExtractedInvoice(page_range=(group[0].index, group[-1].index))
            inv.issues.append(
                Issue(
                    code="extract_internal_error",
                    severity="error",
                    message="The engine could not read this document automatically. Enter the details manually.",
                )
            )
        inv.engine_version = ENGINE_VERSION
        if qr is not None and len(invoices) == 0:
            apply_qr_evidence(inv, qr)
        if inv.text_source == "ocr" and (inv.ocr_mean_confidence or 0) < 0.75:
            inv.issues.append(
                Issue(
                    code="extract_low_ocr_quality",
                    severity="warning",
                    message="The scan is hard to read; values need careful review.",
                )
            )
        validate_invoice(inv, opts.validation, today=opts.today)
        invoices.append(inv)
    if not invoices or all(
        (i.document.document_type.value or DocumentType.UNKNOWN) == DocumentType.UNKNOWN and not i.items
        for i in invoices
    ):
        for i in invoices:
            i.issues.append(
                Issue(
                    code="extract_not_an_invoice",
                    severity="warning",
                    message="This document does not look like an invoice.",
                )
            )
    _ = gstin  # imported for side-effect-free availability in callers
    return ProcessResult(inspection, invoices, reports, hashes, time.perf_counter() - t0)
