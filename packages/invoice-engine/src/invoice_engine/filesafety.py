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

from PIL import Image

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
    if head.startswith(b"%PDF-") or (b"%PDF-" in head[:1024]):
        return FileKind.PDF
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


def _scan_pdf_markers(path: Path) -> list[str]:
    found: set[str] = set()
    with path.open("rb") as f:
        prev = b""
        for chunk in iter(lambda: f.read(4 * 1024 * 1024), b""):
            window = prev + chunk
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
        return _inspect_pdf(path, digest, size, limits, password)
    return _inspect_image(path, kind, digest, size, limits)


def _inspect_pdf(path: Path, digest: str, size: int, limits: Limits, password: str | None) -> Inspection:
    import pypdfium2 as pdfium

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
    return Inspection(
        FileKind.PDF, SafetyStatus.OK, digest, size, page_count=pages, encrypted=password is not None, warnings=warnings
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
            im.verify()  # structural check without full decode
    except Image.DecompressionBombError:
        return Inspection(kind, SafetyStatus.DECOMPRESSION_BOMB, digest, size, detail="Image exceeds pixel budget.")
    except Exception as exc:
        return Inspection(kind, SafetyStatus.CORRUPT, digest, size, detail=f"Image could not be read: {exc}")
    return Inspection(kind, SafetyStatus.OK, digest, size, page_count=frames)
