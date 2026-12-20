"""Content-based file type detection and safety checks for uploaded documents.

Nothing in an uploaded file is ever executed: PDFs are opened without a form/JavaScript environment,
images are decoded only after their declared dimensions pass the pixel budget, and file names are never
used to decide the type.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Any

from PIL import Image

from .pdfium_lock import PDFIUM_LOCK

# Pillow raises DecompressionBombError above 2x this value; we check dimensions before decoding as well.
MAX_IMAGE_PIXELS = 120_000_000  # ~ an A3 page at 1200 dpi
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS


class FileKind(StrEnum):
    PDF = "pdf"
    JPEG = "jpeg"
    PNG = "png"
    TIFF = "tiff"
    BMP = "bmp"
    WEBP = "webp"
    UNKNOWN = "unknown"

    @property
    def is_image(self) -> bool:
        return self in {FileKind.JPEG, FileKind.PNG, FileKind.TIFF, FileKind.BMP, FileKind.WEBP}


class SafetyStatus(StrEnum):
    OK = "ok"
    EMPTY = "empty"
    TOO_LARGE = "too_large"
    UNSUPPORTED = "unsupported"
    CORRUPT = "corrupt"
    PASSWORD_REQUIRED = "password_required"  # noqa: S105 - status name, not a secret
    WRONG_PASSWORD = "wrong_password"  # noqa: S105 - status name, not a secret
    TOO_MANY_PAGES = "too_many_pages"
    DECOMPRESSION_BOMB = "decompression_bomb"


@dataclass
class Limits:
    max_file_bytes: int = 200 * 1024 * 1024
    max_pages: int = 500
    max_image_pixels: int = MAX_IMAGE_PIXELS


@dataclass
class Inspection:
    kind: FileKind
    status: SafetyStatus
    sha256: str
    size_bytes: int
    page_count: int = 0
    encrypted: bool = False
    warnings: list[str] = field(default_factory=list)
    detail: str | None = None

    @property
    def processable(self) -> bool:
        return self.status == SafetyStatus.OK


def sniff(head: bytes) -> FileKind:
    if head.startswith(b"%PDF-"):
        return FileKind.PDF
    # A signature at offset 0 wins: an image whose metadata happens to hold "%PDF-" is still that image.
    if head.startswith(b"\xff\xd8\xff"):
        return FileKind.JPEG
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return FileKind.PNG
    if head.startswith((b"II*\x00", b"MM\x00*")):
        return FileKind.TIFF
    if head.startswith(b"BM") and len(head) > 14:
        return FileKind.BMP
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return FileKind.WEBP
    if b"%PDF-" in head[:1024]:  # PDF readers accept a header after leading junk (e.g. mail gateways)
        return FileKind.PDF
    return FileKind.UNKNOWN


# Markers of active or embedded content in PDF objects. We never execute them; we report them.
_PDF_ACTIVE = {
    rb"/JavaScript": "embedded JavaScript",
    rb"/JS\b": "embedded JavaScript",
    rb"/Launch": "launch action",
    rb"/EmbeddedFiles?": "embedded file attachment",
    rb"/OpenAction": "automatic open action",
    rb"/RichMedia": "rich media content",
    rb"/XFA": "XFA form",
    rb"/SubmitForm": "form submission action",
    rb"/URI\s*\(": "external link",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


# PDF names may escape any character as #xx: /J#61vaScript is the same name as /JavaScript.
_PDF_NAME_ESCAPE = re.compile(rb"#([0-9A-Fa-f]{2})")


def _scan_pdf_markers(path: Path) -> list[str]:
    found: set[str] = set()
    with path.open("rb") as f:
        prev = b""
        for chunk in iter(lambda: f.read(4 * 1024 * 1024), b""):
            window = _PDF_NAME_ESCAPE.sub(lambda m: bytes([int(m.group(1), 16)]), prev + chunk)
            for pat, label in _PDF_ACTIVE.items():
                if re.search(pat, window):
                    found.add(label)
            prev = chunk[-64:]
    return sorted(found)


def inspect_file(path: Path, *, limits: Limits | None = None, password: str | None = None) -> Inspection:
    limits = limits or Limits()
    size = path.stat().st_size
    digest = sha256_file(path) if size else hashlib.sha256(b"").hexdigest()
    if size == 0:
        return Inspection(FileKind.UNKNOWN, SafetyStatus.EMPTY, digest, 0, detail="The file is empty.")
    with path.open("rb") as f:
        head = f.read(2048)
    kind = sniff(head)
    if size > limits.max_file_bytes:
        return Inspection(
            kind, SafetyStatus.TOO_LARGE, digest, size, detail=f"File exceeds {limits.max_file_bytes} bytes."
        )
    if kind == FileKind.UNKNOWN:
        return Inspection(
            kind, SafetyStatus.UNSUPPORTED, digest, size, detail="Unsupported or unrecognised file content."
        )
    if kind == FileKind.PDF:
        with PDFIUM_LOCK:
            return _inspect_pdf(path, digest, size, limits, password)
    result = _inspect_image(path, kind, digest, size, limits)
    if b"%PDF-" in head[:1024]:
        result.warnings.append("the image also contains a PDF header (polyglot file); it is read as an image only")
    return result


def _has_area(pdf: Any, index: int) -> bool:
    """False for a page whose MediaBox has zero width or height (pdfium substitutes a default size when rendering,
    but the text layer has no coordinate space)."""
    page = pdf[index]
    try:
        x0, y0, x1, y1 = page.get_mediabox()
        return bool(abs(x1 - x0) > 0 and abs(y1 - y0) > 0)
    finally:
        page.close()


def _inspect_pdf(path: Path, digest: str, size: int, limits: Limits, password: str | None) -> Inspection:
    import pypdfium2 as pdfium
    import pypdfium2.raw as pdfium_c

    warnings = _scan_pdf_markers(path)
    try:
        pdf = pdfium.PdfDocument(str(path), password=password)
    except pdfium.PdfiumError as exc:
        msg = str(exc).lower()
        if "password" in msg:
            status = SafetyStatus.WRONG_PASSWORD if password else SafetyStatus.PASSWORD_REQUIRED
            return Inspection(
                FileKind.PDF,
                status,
                digest,
                size,
                encrypted=True,
                warnings=warnings,
                detail="The PDF is password protected.",
            )
        return Inspection(
            FileKind.PDF,
            SafetyStatus.CORRUPT,
            digest,
            size,
            warnings=warnings,
            detail=f"The PDF could not be opened: {exc}",
        )
    try:
        pages = len(pdf)
        # Structural checks through pdfium's document model: they also see objects inside compressed object
        # streams, which the byte scan above cannot read.
        if pdfium_c.FPDFDoc_GetJavaScriptActionCount(pdf.raw) > 0:
            warnings = sorted({*warnings, "embedded JavaScript"})
        if pdfium_c.FPDFDoc_GetAttachmentCount(pdf.raw) > 0:
            warnings = sorted({*warnings, "embedded file attachment"})
        encrypted = password is not None or pdfium_c.FPDF_GetSecurityHandlerRevision(pdf.raw) != -1
        flat = [] if pages > limits.max_pages else [i + 1 for i in range(pages) if not _has_area(pdf, i)]
    finally:
        pdf.close()
    if pages == 0:
        return Inspection(FileKind.PDF, SafetyStatus.CORRUPT, digest, size, detail="The PDF has no pages.")
    if pages > limits.max_pages:
        return Inspection(
            FileKind.PDF,
            SafetyStatus.TOO_MANY_PAGES,
            digest,
            size,
            page_count=pages,
            detail=f"The PDF has {pages} pages; the configured limit is {limits.max_pages}.",
        )
    if flat:
        return Inspection(
            FileKind.PDF,
            SafetyStatus.CORRUPT,
            digest,
            size,
            page_count=pages,
            warnings=warnings,
            detail=f"PDF page {flat[0]} has no area (zero width or height).",
        )
    return Inspection(
        FileKind.PDF, SafetyStatus.OK, digest, size, page_count=pages, encrypted=encrypted, warnings=warnings
    )


def _inspect_image(path: Path, kind: FileKind, digest: str, size: int, limits: Limits) -> Inspection:
    try:
        with Image.open(path) as im:
            w, h = im.size  # header only; pixels not decoded yet
            frames = getattr(im, "n_frames", 1)
            if w * h > limits.max_image_pixels or w * h * frames > limits.max_image_pixels * 4:
                return Inspection(
                    kind,
                    SafetyStatus.DECOMPRESSION_BOMB,
                    digest,
                    size,
                    detail=f"Image dimensions {w}x{h}x{frames} exceed the safe pixel budget.",
                )
            if frames > limits.max_pages:
                return Inspection(kind, SafetyStatus.TOO_MANY_PAGES, digest, size, page_count=frames)
            # Every page of a multi-page image declares its own size; seeking reads headers only.
            total = 0
            for i in range(1, frames):
                im.seek(i)
                fw, fh = im.size
                total += fw * fh
                if fw * fh > limits.max_image_pixels or w * h + total > limits.max_image_pixels * 4:
                    return Inspection(
                        kind,
                        SafetyStatus.DECOMPRESSION_BOMB,
                        digest,
                        size,
                        detail=f"Page {i + 1} of the image ({fw}x{fh}) exceeds the safe pixel budget.",
                    )
        with Image.open(path) as im:
            im.verify()  # structural check without full decode
        if kind == FileKind.JPEG:
            # verify() does not read JPEG scan data; a reduced-size draft decode does, and detects truncation cheaply
            with Image.open(path) as im:
                im.draft("L", (max(1, w // 8), max(1, h // 8)))
                im.load()
    except Image.DecompressionBombError:
        return Inspection(kind, SafetyStatus.DECOMPRESSION_BOMB, digest, size, detail="Image exceeds pixel budget.")
    except Exception as exc:
        return Inspection(kind, SafetyStatus.CORRUPT, digest, size, detail=f"Image could not be read: {exc}")
    return Inspection(kind, SafetyStatus.OK, digest, size, page_count=frames)
