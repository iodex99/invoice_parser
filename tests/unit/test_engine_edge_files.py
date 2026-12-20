"""File safety, PDF text layer, e-invoice QR and duplicate edge cases. All files are generated in the test."""

import base64
import io
import json
import struct
import subprocess
import sys
import zlib
from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest
from invoice_engine.duplicates import DuplicateKind, Fingerprint, find_duplicates, invoice_no_key
from invoice_engine.filesafety import FileKind, SafetyStatus, inspect_file, sniff
from invoice_engine.pdftext import extract_pdf_text
from invoice_engine.qr import parse_einvoice_jws
from PIL import Image


def _pdf(catalog_extra: bytes = b"", extra_objs: tuple[bytes, ...] = (), mediabox: bytes = b"[0 0 612 792]") -> bytes:
    """A minimal one-page PDF with a little text, built by hand so each structure is explicit."""
    content = b"BT /F1 12 Tf 10 10 Td (Synthetic invoice text one two three four five six seven) Tj ET"
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R " + catalog_extra + b">>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox " + mediabox + b" /Contents 4 0 R "
        b"/Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        *extra_objs,
    ]
    out = b"%PDF-1.7\n"
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % i + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    out += b"".join(b"%010d 00000 n \n" % o for o in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    return out


def _write(tmp_path: Path, name: str, data: bytes) -> Path:
    p = tmp_path / name
    p.write_bytes(data)
    return p


def _jpeg(size: tuple[int, int] = (200, 200)) -> bytes:
    b = io.BytesIO()
    Image.new("RGB", size, "white").save(b, "JPEG")
    return b.getvalue()


# ------------------------------------------------------------------------------------------ file safety
def test_empty_and_truncated_files(tmp_path: Path) -> None:
    assert inspect_file(_write(tmp_path, "e.pdf", b"")).status == SafetyStatus.EMPTY
    good = _pdf()
    assert inspect_file(_write(tmp_path, "ok.pdf", good)).status == SafetyStatus.OK
    assert inspect_file(_write(tmp_path, "t.pdf", good[: len(good) // 2])).status == SafetyStatus.CORRUPT


def test_wrong_extension_is_ignored(tmp_path: Path) -> None:
    r = inspect_file(_write(tmp_path, "scan.pdf", _jpeg()))
    assert r.kind == FileKind.JPEG and r.status == SafetyStatus.OK


def test_heic_is_reported_unsupported(tmp_path: Path) -> None:
    r = inspect_file(_write(tmp_path, "p.heic", b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic" + b"\x00" * 64))
    assert r.status == SafetyStatus.UNSUPPORTED


@pytest.mark.parametrize(
    ("catalog", "objs", "label"),
    [
        (b"/OpenAction 6 0 R", (b"<< /S /JavaScript /JS (app.alert(1)) >>",), "embedded JavaScript"),
        # PDF names may hex-escape any character: /J#61vaScript is /JavaScript
        (b"/OpenAction 6 0 R", (b"<< /S /J#61vaScript /J#53 (app.alert(1)) >>",), "embedded JavaScript"),
        (b"/OpenAction 6 0 R", (b"<< /S /L#61unch /F (cmd.exe) >>",), "launch action"),
        (
            b"/Names << /EmbeddedFile#73 << /Names [(a.bin) 6 0 R] >> >>",
            (b"<< /Type /Filespec /F (a.bin) /EF << /F 7 0 R >> >>", b"<< /Length 2 >>\nstream\nMZ\nendstream"),
            "embedded file attachment",
        ),
    ],
)
def test_active_pdf_content_is_reported(tmp_path: Path, catalog: bytes, objs: tuple[bytes, ...], label: str) -> None:
    r = inspect_file(_write(tmp_path, "a.pdf", _pdf(catalog, objs)))
    assert r.status == SafetyStatus.OK  # reported, never executed
    assert label in r.warnings


def test_encrypted_pdf_without_password_is_password_required(tmp_path: Path) -> None:
    import pypdfium2 as pdfium

    # pdfium cannot write encrypted files; craft the trailer /Encrypt reference by hand (standard handler, RC4 40).
    enc = b"<< /Filter /Standard /V 1 /R 2 /O <" + b"00" * 32 + b"> /U <" + b"00" * 32 + b"> /P -4 >>"
    data = _pdf(extra_objs=(enc,)).replace(b"/Root 1 0 R", b"/Root 1 0 R /Encrypt 6 0 R /ID [<00><00>]")
    p = _write(tmp_path, "enc.pdf", data)
    try:
        pdfium.PdfDocument(str(p)).close()
        pytest.skip("this pdfium build opened the crafted file without a password")
    except pdfium.PdfiumError:
        pass
    r = inspect_file(p)
    assert r.status == SafetyStatus.PASSWORD_REQUIRED and r.encrypted


def test_zero_area_pdf_page_is_rejected_and_does_not_crash_text_extraction(tmp_path: Path) -> None:
    p = _write(tmp_path, "z.pdf", _pdf(mediabox=b"[0 0 0 0]"))
    assert inspect_file(p).status == SafetyStatus.CORRUPT
    pages, _ = extract_pdf_text(p)  # defence in depth: no ZeroDivisionError
    assert pages[0].words == []


def test_image_starting_with_jpeg_magic_is_a_jpeg_even_if_it_contains_a_pdf_header(tmp_path: Path) -> None:
    jpg = _jpeg()
    poly = jpg[:2] + b"\xff\xfe\x00\x12%PDF-1.4 comment" + jpg[2:]  # JPEG COM segment holding a PDF header
    assert sniff(poly[:2048]) == FileKind.JPEG
    r = inspect_file(_write(tmp_path, "poly.jpg", poly))
    assert r.kind == FileKind.JPEG and r.status == SafetyStatus.OK
    assert any("PDF" in w for w in r.warnings)


def test_pdf_with_leading_junk_is_still_a_pdf() -> None:
    assert sniff(b"\r\n\r\nX-Mailer junk\r\n%PDF-1.4\n...") == FileKind.PDF


def test_truncated_jpeg_is_corrupt(tmp_path: Path) -> None:
    jpg = _jpeg((400, 400))
    assert inspect_file(_write(tmp_path, "ok.jpg", jpg)).status == SafetyStatus.OK
    assert inspect_file(_write(tmp_path, "t.jpg", jpg[: len(jpg) // 2])).status == SafetyStatus.CORRUPT


@pytest.mark.filterwarnings("ignore::PIL.Image.DecompressionBombWarning")
def test_png_header_with_absurd_dimensions_is_a_bomb(tmp_path: Path) -> None:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    ihdr = struct.pack(">IIBBBBB", 12_000, 12_000, 8, 2, 0, 0, 0)  # 144 MP declared, a few bytes of data
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(b"\0" * 64)) + chunk(b"IEND", b"")
    assert inspect_file(_write(tmp_path, "b.png", png)).status == SafetyStatus.DECOMPRESSION_BOMB


def test_multipage_tiff_checks_every_frame_against_the_pixel_budget(tmp_path: Path) -> None:
    b = io.BytesIO()
    small, big = Image.new("1", (10, 10)), Image.new("1", (11_000, 11_000))  # frame 2: 121 MP > 120 MP budget
    small.save(b, "TIFF", save_all=True, append_images=[big], compression="group4")
    r = inspect_file(_write(tmp_path, "m.tif", b.getvalue()))
    assert r.status == SafetyStatus.DECOMPRESSION_BOMB


def test_multipage_tiff_within_budget_reports_pages(tmp_path: Path) -> None:
    b = io.BytesIO()
    Image.new("RGB", (100, 100)).save(b, "TIFF", save_all=True, append_images=[Image.new("RGB", (100, 100))] * 2)
    r = inspect_file(_write(tmp_path, "m.tif", b.getvalue()))
    assert r.status == SafetyStatus.OK and r.page_count == 3


def test_webp_is_accepted(tmp_path: Path) -> None:
    b = io.BytesIO()
    Image.new("RGB", (64, 64), "white").save(b, "WEBP")
    r = inspect_file(_write(tmp_path, "x.webp", b.getvalue()))
    assert r.kind == FileKind.WEBP and r.status == SafetyStatus.OK


# ------------------------------------------------------------------------------------------ e-invoice QR
def _b64(obj: object) -> str:
    return base64.urlsafe_b64encode(json.dumps(obj).encode()).rstrip(b"=").decode()


@pytest.mark.parametrize("payload", [[1, 2], 123, "text", None, {"data": "[1]"}, {"data": 5}])
def test_qr_with_non_object_payload_is_ignored_not_a_crash(payload: object) -> None:
    assert parse_einvoice_jws(f"{_b64({'alg': 'RS256'})}.{_b64(payload)}.c2ln") is None


def test_qr_with_unreadable_key_file_is_not_verified_rather_than_crashing(tmp_path: Path) -> None:
    key = _write(tmp_path, "irp.pem", b"-----BEGIN PUBLIC KEY-----\nnot a key\n-----END PUBLIC KEY-----\n")
    body = {"data": json.dumps({"SellerGstin": "27AAPFU0939F1ZV", "DocNo": "A/1"})}
    parsed = parse_einvoice_jws(f"{_b64({'alg': 'RS256'})}.{_b64(body)}.c2ln", key)
    assert parsed is not None and parsed.signature_verified is None


# ------------------------------------------------------------------------------------------ duplicates
def _fp(doc: str, **kw: object) -> Fingerprint:
    base: dict[str, object] = {
        "doc_id": doc,
        "company_id": "c1",
        "sha256": "f" * 64,
        "first_page_hash": None,
        "supplier_key": "27AAPFU0939F1ZV",
        "invoice_no_key": invoice_no_key("INV/1"),
        "invoice_date": date(2025, 5, 1),
        "grand_total": Decimal("118"),
    }
    base.update(kw)
    return Fingerprint(**base)  # type: ignore[arg-type]


def test_invoices_split_from_one_file_are_not_exact_duplicates_of_each_other() -> None:
    first = _fp("a", part_index=0, invoice_no_key=invoice_no_key("INV/1"))
    second = _fp("b", part_index=1, invoice_no_key=invoice_no_key("INV/2"))
    assert find_duplicates(second, [first]) == []


def test_same_file_and_part_uploaded_again_is_an_exact_duplicate() -> None:
    m = find_duplicates(_fp("b", part_index=1), [_fp("a", part_index=1)])
    assert m and m[0].kind == DuplicateKind.EXACT_FILE


def test_invoice_number_whitespace_and_case_do_not_hide_a_duplicate() -> None:
    a = _fp("a", sha256="1" * 64, invoice_no_key=invoice_no_key("INV / 25-26 / 0101"))
    b = _fp("b", sha256="2" * 64, invoice_no_key=invoice_no_key("inv/25-26/101 "))
    assert find_duplicates(b, [a])[0].kind == DuplicateKind.ACCOUNTING


def test_same_number_from_a_different_supplier_is_not_a_duplicate() -> None:
    a = _fp("a", sha256="1" * 64)
    b = _fp("b", sha256="2" * 64, supplier_key="29AAGCB7383J1Z4")
    assert find_duplicates(b, [a]) == []


# ------------------------------------------------------------------------------------------ several users at once
_AT_ONCE = """
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from invoice_engine.filesafety import inspect_file
from invoice_engine.pdftext import page_count, render_page

f = Path(sys.argv[1])
def use(i):
    return (render_page(f, 0, dpi=50).width > 0, page_count(f) == 1, inspect_file(f).processable)
with ThreadPoolExecutor(6) as ex:
    assert all(all(r) for r in ex.map(use, range(120)))
"""


def test_pdfs_can_be_used_by_many_threads_at_once(tmp_path: Path) -> None:
    """pdfium is not thread safe: without PDFIUM_LOCK two reviewers opening pages together end the whole server.
    Run in its own process, because the failure is a crash and not an exception."""
    pdf = _write(tmp_path, "ok.pdf", _pdf())
    r = subprocess.run([sys.executable, "-c", _AT_ONCE, str(pdf)], capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr[-500:]}"
