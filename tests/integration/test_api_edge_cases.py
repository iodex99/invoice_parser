"""Edge cases of the firm-local API: hostile uploads, odd review edits, paging bounds, sign-in abuse and error shapes.

Synthetic invoices only. Each test states the behaviour the API promises, not the behaviour it happened to have.
"""

from __future__ import annotations

import io
import json
import struct
import zipfile
import zlib
from collections.abc import Iterator
from datetime import date
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

import pyotp
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update

pytest.importorskip("local_api")

from local_api.app import create_app
from local_api.config import Settings
from local_api.db import Document
from local_api.processing import run_worker_once, safe_display_name

ADMIN_PW = "Correct-Horse-42"


@pytest.fixture
def client(tmp_path: Path) -> Iterator[TestClient]:
    s = Settings(data_dir=tmp_path / "data", run_worker=False, allowed_hosts=["testserver"], enforce_license=False)
    app = create_app(s)
    with TestClient(app) as c:
        c.app_state = app.state.ip  # type: ignore[attr-defined]
        yield c


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def setup_admin(c: TestClient) -> str:
    r = c.post("/api/setup", json={"username": "admin", "display_name": "Firm Admin", "password": ADMIN_PW})
    assert r.status_code == 201, r.text
    return str(r.json()["token"])


def drain(c: TestClient) -> int:
    st = c.app_state  # type: ignore[attr-defined]
    n = 0
    with st.sessionmaker() as db:
        while run_worker_once(db, st.settings, None, st.box):
            n += 1
    return n


def make_user(c: TestClient, admin: str, username: str, role: str) -> str:
    r = c.post(
        "/api/users",
        headers=auth(admin),
        json={"username": username, "display_name": username.title(), "role": role, "password": "Temp-Pass-991"},
    )
    assert r.status_code == 201, r.text
    tok = c.post("/api/auth/login", json={"username": username, "password": "Temp-Pass-991"}).json()["token"]
    r = c.post(
        "/api/auth/change-password",
        headers=auth(tok),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    assert r.status_code == 204, r.text
    return str(tok)


def company_and_batch(c: TestClient, admin: str, synth: ModuleType) -> tuple[dict[str, Any], dict[str, Any]]:
    seller = synth.SELLERS[0]
    company = c.post("/api/companies", headers=auth(admin), json={"name": seller.name, "gstins": [seller.gstin]})
    assert company.status_code == 201, company.text
    batch = c.post(f"/api/companies/{company.json()['id']}/batches", headers=auth(admin), json={"name": "Edge"})
    assert batch.status_code == 201, batch.text
    return company.json(), batch.json()


_RENDERED: dict[str, bytes] = {}


def invoice_pdf(synth: ModuleType, tmp: Path) -> Path:
    """One synthetic tax invoice (rendered once per test session, written to the test's folder)."""
    if not _RENDERED:
        seller = synth.SELLERS[0]
        spec = next(
            s
            for s in synth.build_corpus(30, 4242)
            if s.seller is seller and s.title == "TAX INVOICE" and not s.extra_pages_of_items
        )
        out = tmp / f"{spec.slug}.pdf"
        synth.render(spec, out)
        _RENDERED[out.name] = out.read_bytes()
    name, data = next(iter(_RENDERED.items()))
    p = tmp / name
    p.write_bytes(data)
    return p


def upload(c: TestClient, token: str, batch_id: str, *files: tuple[str, bytes]) -> Any:
    return c.post(
        f"/api/batches/{batch_id}/files",
        headers=auth(token),
        files=[("files", (name, data, "application/octet-stream")) for name, data in files],
    )


@pytest.fixture
def reviewed(client: TestClient, synth: ModuleType, tmp_path: Path) -> dict[str, Any]:
    """One processed synthetic invoice, ready for review."""
    admin = setup_admin(client)
    company, batch = company_and_batch(client, admin, synth)
    pdf = invoice_pdf(synth, tmp_path)
    r = upload(client, admin, batch["id"], (pdf.name, pdf.read_bytes()))
    assert r.status_code == 201 and len(r.json()["accepted"]) == 1, r.text
    assert drain(client) == 1
    doc = r.json()["accepted"][0]
    detail = client.get(f"/api/documents/{doc['id']}", headers=auth(admin)).json()
    assert detail["status"] in ("auto_ready", "needs_review"), detail["status_reason"]
    return {"admin": admin, "company": company, "batch": batch, "doc": detail, "pdf": pdf}


def current(c: TestClient, token: str, doc_id: str) -> dict[str, Any]:
    r = c.get(f"/api/documents/{doc_id}", headers=auth(token))
    assert r.status_code == 200, r.text
    return dict(r.json())


def edit(c: TestClient, token: str, doc_id: str, **body: Any) -> Any:
    version = current(c, token, doc_id)["version"]
    return c.patch(f"/api/documents/{doc_id}", headers=auth(token), json={"version": version, **body})


def assert_error(r: Any, status: int, code: str) -> None:
    assert r.status_code == status, r.text
    detail = r.json()["detail"]
    assert isinstance(detail, dict) and detail["code"] == code and detail["message"], detail


# ------------------------------------------------------------------------------------------ uploads
def _png_header(width: int, height: int) -> bytes:
    """A tiny PNG that declares huge dimensions (decompression bomb shape)."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(b"\0" * 64)) + chunk(b"IEND", b"")


def test_api_edge_hostile_files_are_refused_or_marked_unsupported(
    client: TestClient, synth: ModuleType, tmp_path: Path
) -> None:
    admin = setup_admin(client)
    _, batch = company_and_batch(client, admin, synth)
    pdf = invoice_pdf(synth, tmp_path).read_bytes()
    docx = io.BytesIO()
    with zipfile.ZipFile(docx, "w") as zf:
        zf.writestr("word/document.xml", "<w:document/>")
    refused = {
        "empty.pdf": b"",
        "archive.pdf": docx.getvalue(),
        "setup.pdf": b"MZ\x90\x00" + b"\x00" * 200,
        "letter.docx": docx.getvalue(),
        "notes.pdf": b"plain text pretending to be a PDF",
    }
    r = upload(client, admin, batch["id"], *refused.items())
    assert r.status_code == 201, r.text
    assert sorted(x["name"] for x in r.json()["rejected"]) == sorted(refused)
    assert r.json()["accepted"] == []

    # accepted by type, then stopped by the safety checks without crashing the worker
    unsafe = {
        "corrupt.pdf": b"%PDF-1.7\n1 0 obj garbage\n%%EOF",
        "truncated.pdf": pdf[: len(pdf) // 2],
        "bomb.png": _png_header(60000, 60000),
    }
    r = upload(client, admin, batch["id"], *unsafe.items())
    assert r.status_code == 201 and len(r.json()["accepted"]) == 3, r.text
    drain(client)
    docs = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"]
    assert {d["original_name"]: d["status"] for d in docs} == dict.fromkeys(unsafe, "unsupported")


def test_api_edge_pdf_header_after_leading_bytes_is_accepted(
    client: TestClient, synth: ModuleType, tmp_path: Path
) -> None:
    """PDF readers accept a header anywhere in the first 1024 bytes (as the engine's own sniffing does); the
    upload check used to look at 64 bytes only and refused such files."""
    admin = setup_admin(client)
    _, batch = company_and_batch(client, admin, synth)
    pdf = invoice_pdf(synth, tmp_path).read_bytes()
    r = upload(client, admin, batch["id"], ("scanner-output.pdf", b"\r\n" * 60 + pdf))
    assert r.status_code == 201 and len(r.json()["accepted"]) == 1, r.text
    drain(client)
    doc = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"][0]
    assert doc["status"] in ("auto_ready", "needs_review"), doc


def test_api_edge_file_names_are_display_only(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    _, batch = company_and_batch(client, admin, synth)
    pdf = invoice_pdf(synth, tmp_path).read_bytes()
    names = [
        "..\\..\\windows\\x.pdf",
        "../../etc/passwd",
        "con.pdf",
        "कर चालान.pdf",
        "a" * 1000 + ".pdf",
        "same.pdf",
        "same.pdf",
        "invoice‮fdp.exe",
    ]
    r = upload(client, admin, batch["id"], *[(n, pdf) for n in names])
    assert r.status_code == 201 and len(r.json()["accepted"]) == len(names), r.text
    shown = [d["original_name"] for d in r.json()["accepted"]]
    assert shown[:4] == ["x.pdf", "passwd", "con.pdf", "कर चालान.pdf"]
    assert len(shown[4]) == 255 and shown[5] == shown[6] == "same.pdf"
    assert shown[7] == "invoicefdp.exe"  # no right-to-left override to disguise the name
    st = client.app_state  # type: ignore[attr-defined]
    with st.sessionmaker() as db:
        for d in db.query(Document):
            assert Path(d.stored_path).resolve().is_relative_to(st.settings.documents_dir.resolve())
    # the same content is stored once; the duplicates are flagged for review
    assert len({d["id"] for d in r.json()["accepted"]}) == len(names)


def test_api_edge_display_name_strips_controls() -> None:
    assert safe_display_name("a\x00b\x1f\x7f\x85c.pdf") == "abc.pdf"
    assert safe_display_name("x⁦y⁩z‪.pdf") == "xyz.pdf"
    assert safe_display_name("क्‍ष.pdf") == "क्‍ष.pdf"  # joiners stay
    assert safe_display_name("") == safe_display_name("..\\") == "unnamed"


def test_api_edge_parts_of_one_file_are_not_identical_file_duplicates(
    client: TestClient, synth: ModuleType, tmp_path: Path
) -> None:
    """A multi-invoice PDF is split into one document per invoice; they share the file's SHA-256 but part 2 is
    not 'the same file uploaded again' as part 1."""
    import pypdfium2 as pdfium

    admin = setup_admin(client)
    _, batch = company_and_batch(client, admin, synth)
    seller = synth.SELLERS[0]
    specs = [
        s
        for s in synth.build_corpus(30, 4242)
        if s.seller is seller and s.title == "TAX INVOICE" and not s.extra_pages_of_items
    ][:2]
    combined = pdfium.PdfDocument.new()
    for spec in specs:
        part = tmp_path / f"{spec.slug}.pdf"
        synth.render(spec, part)
        combined.import_pages(pdfium.PdfDocument(str(part)))
    two = tmp_path / "two-invoices.pdf"
    combined.save(str(two))
    r = upload(client, admin, batch["id"], (two.name, two.read_bytes()))
    assert r.status_code == 201 and len(r.json()["accepted"]) == 1, r.text
    drain(client)
    docs = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"]
    assert sorted(d["part_index"] for d in docs) == [0, 1], docs
    for d in docs:
        detail = current(client, admin, d["id"])
        kinds = [c["kind"] for c in detail["duplicate_candidates"]]
        assert "exact_file" not in kinds and "identical" not in (d["status_reason"] or "").lower(), detail
    # the same file uploaded again is still an identical-file duplicate, part for part
    r = upload(client, admin, batch["id"], ("again.pdf", two.read_bytes()))
    drain(client)
    again = [
        d
        for d in client.get("/api/documents", headers=auth(admin)).json()["items"]
        if d["original_name"] == "again.pdf"
    ]
    assert sorted(d["part_index"] for d in again) == [0, 1]
    for d in again:
        detail = current(client, admin, d["id"])
        matched = {c["document_id"] for c in detail["duplicate_candidates"] if c["kind"] == "exact_file"}
        original = next(x for x in docs if x["part_index"] == d["part_index"])
        assert matched == {original["id"]}, detail["duplicate_candidates"]


def test_api_edge_upload_to_closed_or_unknown_batch(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    company, batch = company_and_batch(client, admin, synth)
    pdf = invoice_pdf(synth, tmp_path).read_bytes()
    assert_error(upload(client, admin, "nope", ("a.pdf", pdf)), 404, "not_found")
    # a paused batch still takes files (processing waits); a cancelled one does not
    assert client.post(f"/api/batches/{batch['id']}/pause", headers=auth(admin)).status_code == 200
    assert upload(client, admin, batch["id"], ("a.pdf", pdf)).status_code == 201
    assert client.post(f"/api/batches/{batch['id']}/cancel", headers=auth(admin)).status_code == 200
    assert_error(upload(client, admin, batch["id"], ("b.pdf", pdf)), 409, "batch_closed")
    assert_error(client.post(f"/api/batches/{batch['id']}/resume", headers=auth(admin)), 409, "invalid_state")
    # an archived company takes no new batches
    r = client.patch(f"/api/companies/{company['id']}", headers=auth(admin), json={"version": 1, "archived": True})
    assert r.status_code == 200, r.text
    r = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "Late"})
    assert_error(r, 404, "not_found")


def test_api_edge_too_many_files_in_one_request_uses_error_shape(client: TestClient, synth: ModuleType) -> None:
    admin = setup_admin(client)
    _, batch = company_and_batch(client, admin, synth)
    r = upload(client, admin, batch["id"], *[(f"f{i}.pdf", b"x") for i in range(1001)])
    assert r.status_code == 400, r.text
    assert isinstance(r.json()["detail"], dict) and r.json()["detail"]["code"] == "bad_request"


# ------------------------------------------------------------------------------------------ review edits
def test_api_edge_edit_refuses_numbers_that_are_not_amounts(client: TestClient, reviewed: dict[str, Any]) -> None:
    """Decimal() alone takes NaN, Infinity, exponents and underscores; NaN crashed validation and Infinity was
    saved, after which every load of the document failed."""
    admin, doc = reviewed["admin"], reviewed["doc"]
    for raw in ("NaN", "-sNaN", "Infinity", "-inf", "1e9", "1E+50", "1e999999", "1_000", "0x10", "1" * 16, "0.1234567"):
        before = current(client, admin, doc["id"])
        r = edit(client, admin, doc["id"], changes={"totals.grand_total": raw})
        assert_error(r, 422, "invalid_edit")
        assert "totals.grand_total" in r.json()["detail"]["message"], raw
        after = current(client, admin, doc["id"])
        assert after["version"] == before["version"] and after["extraction"] == before["extraction"], raw
        # the document is still usable afterwards
        assert edit(client, admin, doc["id"], changes={"document.po_number": f"PO-{raw}"}).status_code == 200, raw


def test_api_edge_edit_accepts_plain_amounts(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin, doc = reviewed["admin"], reviewed["doc"]
    extracted = doc["extraction"]["totals"]["grand_total"]
    for raw, stored in (
        ("1,00,000.00", "100000.00"),
        ("₹ 1,234.50", "1234.50"),
        ("-500", "-500"),
        ("+12.5", "12.5"),
        ("999999999999999.999999", "999999999999999.999999"),
        (1500, "1500"),
    ):
        r = edit(client, admin, doc["id"], changes={"totals.grand_total": raw})
        assert r.status_code == 200, r.text
        gt = r.json()["extraction"]["totals"]["grand_total"]
        assert gt["user_value"] == stored and r.json()["grand_total"] == stored, (raw, gt)
        # evidence first: the extracted value and its evidence are kept beside the correction
        assert gt["value"] == extracted["value"] and gt["evidence"] == extracted["evidence"]


def test_api_edge_edit_line_amounts_refuse_non_finite(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin, doc = reviewed["admin"], reviewed["doc"]
    for raw in ("NaN", "Infinity"):
        assert_error(edit(client, admin, doc["id"], changes={"items.0.rate": raw}), 422, "invalid_edit")
        assert_error(edit(client, admin, doc["id"], changes={"totals.cgst": raw}), 422, "invalid_edit")


def test_api_edge_edit_yes_no_fields_refuse_other_words(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin, doc = reviewed["admin"], reviewed["doc"]
    assert_error(edit(client, admin, doc["id"], changes={"document.reverse_charge": "maybe"}), 422, "invalid_edit")
    for raw, expected in (("true", True), ("No", False), (True, True), ("0", False)):
        r = edit(client, admin, doc["id"], changes={"document.reverse_charge": raw})
        assert r.status_code == 200, r.text
        assert r.json()["extraction"]["document"]["reverse_charge"]["user_value"] is expected


def test_api_edge_edit_dates(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin, doc = reviewed["admin"], reviewed["doc"]
    for raw in ("31-02-2025", "00-00-0000", "2025-13-01", "tomorrow", "31/02/2025"):
        r = edit(client, admin, doc["id"], changes={"document.invoice_date": raw})
        assert_error(r, 422, "invalid_edit")
    r = edit(client, admin, doc["id"], changes={"document.invoice_date": "29-02-2024"})
    assert r.status_code == 200, r.text
    assert r.json()["invoice_date"] == "2024-02-29"


def test_api_edge_long_text_edits_fit_their_columns(client: TestClient, reviewed: dict[str, Any]) -> None:
    """Search and duplicate keys are VARCHAR(80) and the total VARCHAR(24) (PostgreSQL enforces this)."""
    admin, doc = reviewed["admin"], reviewed["doc"]
    r = edit(
        client,
        admin,
        doc["id"],
        changes={"supplier.legal_name": "N" * 5000, "document.invoice_number": "9" * 5000},
    )
    assert r.status_code == 200, r.text
    assert len(r.json()["extraction"]["supplier"]["legal_name"]["user_value"]) == 500
    r = edit(client, admin, doc["id"], changes={"supplier.gstin": "Z" * 400})
    assert r.status_code == 200, r.text
    st = client.app_state  # type: ignore[attr-defined]
    with st.sessionmaker() as db:
        d = db.get(Document, doc["id"])
        assert d is not None
        assert d.supplier_key and len(d.supplier_key) <= 80
        assert d.invoice_no_key and len(d.invoice_no_key) <= 80
        # an extracted total too long for the summary column leaves it empty instead of failing the save
        ext = json.loads(json.dumps(d.extraction))
        ext["totals"]["grand_total"]["value"] = "1" * 30
        d.extraction = ext
        db.commit()
    r = edit(client, admin, doc["id"], changes={})
    assert r.status_code == 200, r.text
    assert r.json()["extraction"]["totals"]["grand_total"]["value"] == "1" * 30  # never altered
    assert r.json()["grand_total"] is None


def test_api_edge_edit_paths_and_request_shape(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin, doc = reviewed["admin"], reviewed["doc"]
    for path in (
        "document",
        "items",
        "items.0",
        "items.-1.rate",
        "items.999.rate",
        "document.invoice_number.user_value",
        "document.invoice_number.evidence.page",
        "issues.0.message",
        "document.__class__",
    ):
        assert_error(edit(client, admin, doc["id"], changes={path: "1"}), 422, "invalid_edit")
    url = f"/api/documents/{doc['id']}"
    v = current(client, admin, doc["id"])["version"]
    assert_error(client.patch(url, headers=auth(admin), json={"version": v, "extra": 1}), 422, "invalid_request")
    assert_error(client.patch(url, headers=auth(admin), json={"changes": {}}), 422, "invalid_request")
    assert_error(client.patch(url, headers=auth(admin), json={"version": "x"}), 422, "invalid_request")
    assert_error(client.patch(url, headers=auth(admin), json={"version": v + 1}), 409, "stale")
    assert_error(client.patch(url, headers=auth(admin), json={"version": 10**30}), 409, "stale")
    assert_error(client.patch(url, headers=auth(admin), json={"version": v, "add_lines": 51}), 422, "invalid_request")
    assert_error(client.patch(url, headers=auth(admin), json={"version": v, "add_lines": -1}), 422, "invalid_request")
    r = client.patch(url, headers=auth(admin), json={"version": v, "category": "journal"})
    assert_error(r, 422, "invalid_request")
    # 500 lines at most, however many requests it takes
    n = len(current(client, admin, doc["id"])["extraction"]["items"])
    for _ in range((500 - n) // 50):
        assert edit(client, admin, doc["id"], add_lines=50).status_code == 200
    assert_error(edit(client, admin, doc["id"], add_lines=50), 422, "invalid_edit")
    assert_error(client.patch("/api/documents/nope", headers=auth(admin), json={"version": 1}), 404, "not_found")


def test_api_edge_edit_document_without_extraction(client: TestClient, reviewed: dict[str, Any]) -> None:
    """A file in which no invoice was found is 'needs_review' with no extraction: correcting it must answer with
    an error, not crash."""
    admin, doc = reviewed["admin"], reviewed["doc"]
    st = client.app_state  # type: ignore[attr-defined]
    with st.sessionmaker() as db:
        d = db.get(Document, doc["id"])
        assert d is not None
        d.extraction, d.classification = None, None
        d.status, d.status_reason = "needs_review", "No invoice content was found."
        db.commit()
    assert_error(edit(client, admin, doc["id"], changes={"document.po_number": "x"}), 409, "no_extraction")
    v = current(client, admin, doc["id"])["version"]
    r = client.post(f"/api/documents/{doc['id']}/approve", headers=auth(admin), json={"version": v})
    assert_error(r, 409, "no_category")
    r = client.post(f"/api/documents/{doc['id']}/exclude", headers=auth(admin), json={"version": v})
    assert r.status_code == 200 and r.json()["status"] == "excluded"


def test_api_edge_decisions(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin, doc, company = reviewed["admin"], reviewed["doc"], reviewed["company"]
    url = f"/api/documents/{doc['id']}"
    # a total that does not reconcile is an error: approval is refused, nothing is changed to make it fit
    r = edit(client, admin, doc["id"], changes={"totals.grand_total": "1.00"})
    assert r.status_code == 200, r.text
    assert any(i["severity"] == "error" for i in r.json()["extraction"]["issues"])
    assert (
        r.json()["extraction"]["totals"]["grand_total"]["value"] == doc["extraction"]["totals"]["grand_total"]["value"]
    )
    v = r.json()["version"]
    assert_error(client.post(f"{url}/approve", headers=auth(admin), json={"version": v}), 409, "has_errors")
    assert_error(
        client.post(f"{url}/approve", headers=auth(admin), json={"version": v, "x": 1}), 422, "invalid_request"
    )
    r = edit(client, admin, doc["id"], changes={"totals.grand_total": None})
    assert r.status_code == 200 and r.json()["extraction"]["totals"]["grand_total"]["user_value"] is None
    v = r.json()["version"]
    r = client.post(f"{url}/approve", headers=auth(admin), json={"version": v})
    assert r.status_code == 200, r.text
    # approving twice: the old version is stale, the new one is in the wrong state
    assert_error(client.post(f"{url}/approve", headers=auth(admin), json={"version": v}), 409, "stale")
    v = r.json()["version"]
    assert_error(client.post(f"{url}/approve", headers=auth(admin), json={"version": v}), 409, "invalid_state")
    assert_error(client.post(f"{url}/reject", headers=auth(admin), json={"version": v}), 409, "invalid_state")
    assert_error(edit(client, admin, doc["id"], changes={"document.po_number": "x"}), 409, "not_editable")
    r = client.post(f"/api/companies/{company['id']}/exports", headers=auth(admin), json={})
    assert r.status_code == 201, r.text
    v = current(client, admin, doc["id"])["version"]
    assert current(client, admin, doc["id"])["status"] == "exported"
    assert_error(client.post(f"{url}/reopen", headers=auth(admin), json={"version": v}), 409, "invalid_state")
    assert_error(client.post(f"{url}/retry", headers=auth(admin), json={"version": v}), 409, "invalid_state")
    assert_error(edit(client, admin, doc["id"], changes={}), 409, "not_editable")
    # a document of another company cannot be its duplicate
    other = client.post("/api/companies", headers=auth(admin), json={"name": "Other Co"}).json()
    ob = client.post(f"/api/companies/{other['id']}/batches", headers=auth(admin), json={"name": "O"}).json()
    o = upload(client, admin, ob["id"], ("o.pdf", reviewed["pdf"].read_bytes())).json()["accepted"][0]
    drain(client)
    ov = current(client, admin, o["id"])["version"]
    r = client.post(
        f"/api/documents/{o['id']}/mark-duplicate", headers=auth(admin), json={"version": ov, "duplicate_of": doc["id"]}
    )
    assert_error(r, 422, "invalid_duplicate")


# ------------------------------------------------------------------------------------------ roles
def test_api_edge_staff_cannot_delete_or_administer(client: TestClient, reviewed: dict[str, Any]) -> None:
    """Users (and Reviewer accounts from before the roles were merged) do the daily work, but deleting records and
    running the installation stay with the Firm Admin."""
    admin, doc = reviewed["admin"], reviewed["doc"]
    staff = [make_user(client, admin, "ravi", "user"), make_user(client, admin, "meera", "reviewer")]
    v = doc["version"]
    forbidden = [
        ("delete", f"/api/documents/{doc['id']}", {"params": {"version": v, "reason": "test"}}),
        ("delete", "/api/exports/x", {"params": {"reason": "test"}}),
        ("get", "/api/users", {}),
        (
            "post",
            "/api/users",
            {"json": {"username": "zed", "display_name": "Z", "role": "firm_admin", "password": "x"}},
        ),
        ("delete", "/api/users/x", {}),
        ("post", "/api/backups", {}),
        ("get", "/api/audit", {}),
        ("post", "/api/license/import", {"json": {"token": "x"}}),
    ]
    for token in staff:
        for method, url, kw in forbidden:
            r = getattr(client, method)(url, headers=auth(token), **kw)
            assert r.status_code == 403 and r.json()["detail"]["code"] == "forbidden", (method, url, r.text)
        # the daily work is allowed: these reach the handler (404 for an unknown id), not the permission check
        for method, url in (("get", "/api/exports/x/download"), ("post", "/api/rules/x/deactivate")):
            r = getattr(client, method)(url, headers=auth(token))
            assert r.status_code == 404, (method, url, r.text)
    # nothing above changed the document
    assert current(client, admin, doc["id"])["version"] == v


# ------------------------------------------------------------------------------------------ sign-in
def _enable_totp(c: TestClient, token: str) -> tuple[str, list[str]]:
    secret = c.post("/api/auth/totp/setup", headers=auth(token)).json()["secret"]
    r = c.post("/api/auth/totp/enable", headers=auth(token), json={"code": pyotp.TOTP(secret).now()})
    assert r.status_code == 200, r.text
    return str(secret), list(r.json()["recovery_codes"])


def _mfa_token(c: TestClient) -> str:
    r = c.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW})
    assert r.status_code == 200 and r.json()["mfa_required"], r.text
    return str(r.json()["mfa_token"])


def test_api_edge_totp_code_works_once(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    import local_api.security as security

    # a fixed server clock in the middle of a 30-second step: no step boundary can fall inside the test
    clock = [1_800_000_015.0]
    monkeypatch.setattr(security, "time", SimpleNamespace(time=lambda: clock[0]))
    admin = setup_admin(client)
    secret = client.post("/api/auth/totp/setup", headers=auth(admin)).json()["secret"]
    totp = pyotp.TOTP(secret)
    enrol_code = totp.at(clock[0])
    r = client.post("/api/auth/totp/enable", headers=auth(admin), json={"code": enrol_code})
    assert r.status_code == 200, r.text
    # the code just used to enable two-step sign-in cannot be replayed to sign in
    r = client.post("/api/auth/mfa", json={"mfa_token": _mfa_token(client), "code": enrol_code})
    assert_error(r, 401, "invalid_code")
    # the next code works once; replaying it (a shoulder-surfed or intercepted code) does not
    clock[0] += 30
    code = totp.at(clock[0])
    r = client.post("/api/auth/mfa", json={"mfa_token": _mfa_token(client), "code": code})
    assert r.status_code == 200, r.text
    r = client.post("/api/auth/mfa", json={"mfa_token": _mfa_token(client), "code": code})
    assert_error(r, 401, "invalid_code")
    # an older code still inside the clock-skew window is refused too
    r = client.post("/api/auth/mfa", json={"mfa_token": _mfa_token(client), "code": enrol_code})
    assert_error(r, 401, "invalid_code")
    # one step of skew either way is still accepted for a code not used before
    clock[0] += 30
    r = client.post("/api/auth/mfa", json={"mfa_token": _mfa_token(client), "code": totp.at(clock[0] + 30)})
    assert r.status_code == 200, r.text


@pytest.fixture
def strict_client(tmp_path: Path) -> Iterator[TestClient]:
    """Locks out after 3 failures instead of 5: every wrong second-factor code is also checked against ten Argon2
    recovery-code hashes, so fewer attempts keep these tests quick."""
    s = Settings(
        data_dir=tmp_path / "data",
        run_worker=False,
        allowed_hosts=["testserver"],
        enforce_license=False,
        lockout_attempts=3,
    )
    with TestClient(create_app(s)) as c:
        yield c


def test_api_edge_mfa_failures_lock_the_account_across_sign_ins(strict_client: TestClient) -> None:
    """Re-entering the (known) password must not reset the count of wrong second-factor codes."""
    client = strict_client
    admin = setup_admin(client)
    _enable_totp(client, admin)
    for _ in range(2):  # 2 wrong codes, sign in again, 2 more: the third wrong code locks the account
        m = _mfa_token(client)
        for _ in range(2):
            client.post("/api/auth/mfa", json={"mfa_token": m, "code": "000000"})
    assert_error(
        client.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW}), 423, "account_locked"
    )


def test_api_edge_pending_mfa_token_refused_while_locked(strict_client: TestClient) -> None:
    client = strict_client
    admin = setup_admin(client)
    secret, codes = _enable_totp(client, admin)
    first, second = _mfa_token(client), _mfa_token(client)
    for _ in range(3):
        client.post("/api/auth/mfa", json={"mfa_token": first, "code": "000000"})
    assert_error(
        client.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW}), 423, "account_locked"
    )
    # a token handed out before the lock does not get around it, with a code or a recovery code
    assert_error(client.post("/api/auth/mfa", json={"mfa_token": second, "code": codes[0]}), 423, "account_locked")
    r = client.post("/api/auth/mfa", json={"mfa_token": second, "code": pyotp.TOTP(secret).now()})
    assert_error(r, 423, "account_locked")


def test_api_edge_sessions_and_passwords(client: TestClient) -> None:
    from datetime import timedelta

    from local_api.db import Session, utcnow

    admin = setup_admin(client)
    tok = make_user(client, admin, "asha", "user")
    url = "/api/auth/change-password"
    r = client.post(url, headers=auth(tok), json={"current_password": "wrong-one-123", "new_password": "Other-Pass-55"})
    assert_error(r, 403, "invalid_credentials")
    body = {"current_password": "Kite-Run-Pass-7", "new_password": "Kite-Run-Pass-7"}
    assert_error(client.post(url, headers=auth(tok), json=body), 422, "weak_password")
    body = {"current_password": "Kite-Run-Pass-7", "new_password": "asha-asha-asha-1"}
    assert_error(client.post(url, headers=auth(tok), json=body), 422, "weak_password")
    body = {"current_password": "Kite-Run-Pass-7", "new_password": "x" * 257}
    assert_error(client.post(url, headers=auth(tok), json=body), 422, "invalid_request")
    # expired and idle sessions end
    st = client.app_state  # type: ignore[attr-defined]
    with st.sessionmaker() as db:
        for s in db.query(Session):
            if s.user.username == "asha":
                s.expires_at = utcnow() - timedelta(seconds=1)
        db.commit()
    assert_error(client.get("/api/auth/me", headers=auth(tok)), 401, "not_authenticated")
    assert_error(client.get("/api/auth/me", headers={"Authorization": "Bearer "}), 401, "not_authenticated")
    assert_error(client.get("/api/auth/me", headers={"Authorization": "Basic abc"}), 401, "not_authenticated")


# ------------------------------------------------------------------------------------------ listing and search
def test_api_edge_paging_bounds(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin = reviewed["admin"]
    for params in ({"limit": 0}, {"limit": -1}, {"limit": 1001}, {"offset": -1}, {"offset": 10**30}):
        assert_error(client.get("/api/documents", headers=auth(admin), params=params), 422, "invalid_request")
    r = client.get("/api/documents", headers=auth(admin), params={"offset": 10**6})
    assert r.status_code == 200 and r.json()["items"] == [] and r.json()["total"] == 1
    for params in ({"before_id": 10**30}, {"before_id": -(10**30)}, {"limit": 0}):
        assert_error(client.get("/api/audit", headers=auth(admin), params=params), 422, "invalid_request")
    assert client.get("/api/audit", headers=auth(admin), params={"before_id": 2}).status_code == 200
    r = client.get("/api/documents", headers=auth(admin), params={"sort": "id"})
    assert_error(r, 422, "invalid_request")


def test_api_edge_search_treats_wildcards_literally(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin = reviewed["admin"]
    name = reviewed["doc"]["original_name"]
    assert name.startswith("syn_")
    for q in ("%", "s_n", "s%n", "\\", "%%", "'; drop table documents; --", "₹", "कर"):
        r = client.get("/api/documents", headers=auth(admin), params={"q": q})
        assert r.status_code == 200 and r.json()["total"] == 0, (q, r.json()["total"])
    for q in ("_", "syn_", name):
        assert client.get("/api/documents", headers=auth(admin), params={"q": q}).json()["total"] == 1, q
    actions = client.get("/api/audit", headers=auth(admin), params={"action": "%"})
    assert actions.status_code == 200 and actions.json() == []
    actions = client.get("/api/audit", headers=auth(admin), params={"action": "batch."}).json()
    assert actions and all(a["action"].startswith("batch.") for a in actions)


# ------------------------------------------------------------------------------------------ exports
def test_api_edge_export_requests(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin, company = reviewed["admin"], reviewed["company"]
    url = f"/api/companies/{company['id']}/exports"
    assert_error(client.post(url, headers=auth(admin), json={}), 409, "nothing_to_export")
    assert_error(client.post(url, headers=auth(admin), json={"document_ids": []}), 409, "nothing_to_export")
    body = {"date_from": "2026-01-01", "date_to": "2025-01-01"}
    assert_error(client.post(url, headers=auth(admin), json=body), 422, "invalid_request")
    for bad in ({"date_from": "31-12-2025"}, {"date_to": "2025-02-30"}, {"date_from": ""}, {"extra": True}):
        assert_error(client.post(url, headers=auth(admin), json=bad), 422, "invalid_request")
    assert_error(client.post("/api/companies/nope/exports", headers=auth(admin), json={}), 404, "not_found")
    assert_error(client.get("/api/exports/nope/download", headers=auth(admin)), 404, "not_found")


# ------------------------------------------------------------------------------------------ errors and backups
def test_api_edge_framework_errors_use_the_error_shape(client: TestClient) -> None:
    admin = setup_admin(client)
    r = client.get("/api/no-such-route", headers=auth(admin))
    assert_error(r, 404, "not_found")
    r = client.put("/api/companies", headers=auth(admin))
    assert_error(r, 405, "method_not_allowed")
    r = client.post("/api/auth/login", content=b"{", headers={"content-type": "application/json"})
    assert_error(r, 422, "invalid_request")


def test_api_edge_malformed_backups(client: TestClient, tmp_path: Path) -> None:
    from local_api.backup import BackupError, list_backups, verify_backup

    admin = setup_admin(client)
    st = client.app_state  # type: ignore[attr-defined]
    r = client.post("/api/backups", headers=auth(admin))
    assert r.status_code == 201, r.text
    good = st.settings.backups_dir / r.json()["name"]

    def rewrite(name: str, manifest: Any) -> Path:
        out = st.settings.backups_dir / name
        with zipfile.ZipFile(good) as src, zipfile.ZipFile(out, "w") as dst:
            for item in src.infolist():
                if item.filename != "manifest.json":
                    dst.writestr(item, src.read(item.filename))
            dst.writestr("manifest.json", json.dumps(manifest))
        return out

    m = json.loads(zipfile.ZipFile(good).read("manifest.json"))
    tampered = rewrite(
        "InvoiceParser-backup-20000101-000000-tampered.zip", {**m, "files": dict.fromkeys(m["files"], "0" * 64)}
    )
    with pytest.raises(BackupError, match="checksum"):
        verify_backup(tampered)
    odd = [
        rewrite("InvoiceParser-backup-20000101-000001-a.zip", {**m, "files": None}),
        rewrite("InvoiceParser-backup-20000101-000002-b.zip", [1, 2]),
        rewrite("InvoiceParser-backup-20000101-000003-c.zip", {"format": 1}),
    ]
    for p in odd:
        with pytest.raises(BackupError):
            verify_backup(p)
    (st.settings.backups_dir / "InvoiceParser-backup-20000101-000004-d.zip").write_bytes(b"not a zip")
    # a stray or damaged archive in the folder does not break the backup list or the dashboard
    names = [b.path.name for b in list_backups(st.settings)]
    assert good.name in names and tampered.name in names and not any(p.name in names for p in odd)
    assert client.get("/api/backups", headers=auth(admin)).status_code == 200
    assert client.get("/api/dashboard", headers=auth(admin)).status_code == 200


def test_api_edge_admin_requires_two_step_sign_in_per_user(client: TestClient) -> None:
    admin = setup_admin(client)
    r = client.post(
        "/api/users",
        headers=auth(admin),
        json={
            "username": "ravi",
            "display_name": "Ravi",
            "role": "user",
            "password": "Temp-Pass-991",
            "totp_required": True,
        },
    )
    assert r.status_code == 201 and r.json()["totp_required"] and r.json()["totp_setup_required"], r.text
    ravi_id = r.json()["id"]
    r = client.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"})
    assert r.status_code == 200 and not r.json()["mfa_required"], r.text
    staff = r.json()["token"]
    # the password first, then two-step sign-in, then the work
    r = client.post(
        "/api/auth/change-password",
        headers=auth(staff),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    assert r.status_code == 204, r.text
    assert_error(client.get("/api/companies", headers=auth(staff)), 403, "totp_setup_required")
    assert client.get("/api/auth/me", headers=auth(staff)).json()["totp_setup_required"] is True
    secret = client.post("/api/auth/totp/setup", headers=auth(staff)).json()["secret"]
    r = client.post("/api/auth/totp/enable", headers=auth(staff), json={"code": pyotp.TOTP(secret).now()})
    assert r.status_code == 200, r.text
    assert client.get("/api/companies", headers=auth(staff)).status_code == 200
    me = client.get("/api/auth/me", headers=auth(staff)).json()
    assert me["totp_enabled"] and me["totp_required"] and not me["totp_setup_required"]
    # required: the person cannot turn it off
    r = client.post("/api/auth/totp/disable", headers=auth(staff), json={"password": "Kite-Run-Pass-7"})
    assert_error(r, 409, "totp_required")
    # the admin makes it optional again; then it can be turned off
    r = client.patch(f"/api/users/{ravi_id}", headers=auth(admin), json={"totp_required": False})
    assert r.status_code == 200 and not r.json()["totp_required"], r.text
    r = client.post("/api/auth/totp/disable", headers=auth(staff), json={"password": "Kite-Run-Pass-7"})
    assert r.status_code == 204, r.text
    # requiring it for someone already signed in stops them at their next step until it is set up
    r = client.patch(f"/api/users/{ravi_id}", headers=auth(admin), json={"totp_required": True})
    assert r.json()["totp_setup_required"] is True
    assert_error(client.get("/api/companies", headers=auth(staff)), 403, "totp_setup_required")
    secret = client.post("/api/auth/totp/setup", headers=auth(staff)).json()["secret"]
    r = client.post("/api/auth/totp/enable", headers=auth(staff), json={"code": pyotp.TOTP(secret).now()})
    assert r.status_code == 200, r.text
    # only a Firm Admin may change the requirement
    r = client.patch(f"/api/users/{ravi_id}", headers=auth(staff), json={"totp_required": False})
    assert_error(r, 403, "forbidden")
    # after a reset (a lost phone) the requirement stays: it has to be set up again
    assert client.post(f"/api/users/{ravi_id}/reset-totp", headers=auth(admin)).status_code == 204
    assert_error(client.get("/api/companies", headers=auth(staff)), 403, "totp_setup_required")
    # the change is in the audit log
    trail = client.get("/api/audit", headers=auth(admin), params={"action": "user."}).json()
    assert any(e["action"] == "user.updated" and e["details"] == {"totp_required": True} for e in trail)
    assert any(e["action"] == "user.created" and e["details"].get("totp_required") is True for e in trail)


def test_api_edge_document_filters(client: TestClient, reviewed: dict[str, Any]) -> None:
    admin, batch, pdf = reviewed["admin"], reviewed["batch"], reviewed["pdf"]

    def listed(**params: Any) -> dict[str, Any]:
        r = client.get("/api/documents", headers=auth(admin), params=params)
        assert r.status_code == 200, r.text
        return dict(r.json())

    doc = listed()["items"][0]
    day, kind = doc["invoice_date"], doc["category"]
    assert day and kind, doc
    d = date.fromisoformat(day)
    after, before = date.fromordinal(d.toordinal() + 1).isoformat(), date.fromordinal(d.toordinal() - 1).isoformat()
    # invoice date range, both ends included; counts follow the same filters
    assert listed(date_from=day, date_to=day)["total"] == 1
    assert listed(date_from=before)["total"] == 1 and listed(date_to=after)["total"] == 1
    none = listed(date_from=after)
    assert none["total"] == 0 and none["counts"] == {}
    assert listed(date_to=before)["total"] == 0
    r = client.get("/api/documents", headers=auth(admin), params={"date_from": after, "date_to": before})
    assert_error(r, 422, "invalid_request")
    # voucher type
    other = "sales" if kind != "sales" else "purchase"
    assert listed(category=kind)["total"] == 1
    assert listed(category=other)["total"] == 0
    assert listed(category=[other, kind])["total"] == 1
    assert_error(
        client.get("/api/documents", headers=auth(admin), params={"category": "receipt"}), 422, "invalid_request"
    )
    # possible duplicates only: none until the same file comes again
    assert listed(duplicates=True)["total"] == 0
    r = upload(client, admin, batch["id"], ("again.pdf", pdf.read_bytes()))
    assert r.status_code == 201, r.text
    drain(client)
    dups = listed(duplicates=True)["items"]
    assert [x["original_name"] for x in dups] == ["again.pdf"] and dups[0]["duplicates"] >= 1
    assert listed(duplicates=False)["total"] == 2


# ------------------------------------------------------------------------------------------ split and join pages
@pytest.fixture
def three(synth: ModuleType, tmp_path: Path) -> tuple[list[Any], bytes]:
    """Three one-page invoices of different suppliers in one PDF."""
    specs = [s for s in synth.build_corpus(9, 99, layouts=["classic"]) if not s.extra_pages_of_items][:3]
    import pypdfium2 as pdfium

    out = pdfium.PdfDocument.new()
    for k, s in enumerate(specs):
        part = tmp_path / f"{k}.pdf"
        synth.render(s, part)
        out.import_pages(pdfium.PdfDocument(str(part)))
    path = tmp_path / "three.pdf"
    out.save(str(path))
    return specs, path.read_bytes()


def listed(client: TestClient, admin: str, batch: str) -> list[dict[str, Any]]:
    items = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch}).json()["items"]
    return sorted(items, key=lambda d: d["pages"][0])


def act(client: TestClient, token: str, doc: dict[str, Any], what: str, **body: Any) -> Any:
    return client.post(
        f"/api/documents/{doc['id']}/{what}", headers=auth(token), json={"version": doc["version"], **body}
    )


def join(client: TestClient, token: str, doc: dict[str, Any], other: dict[str, Any]) -> Any:
    return act(client, token, doc, "join", other_id=other["id"], other_version=other["version"])


def test_join_then_split_again(client: TestClient, synth: ModuleType, three: tuple[list[Any], bytes]) -> None:
    specs, pdf = three
    admin = setup_admin(client)
    _, batch = company_and_batch(client, admin, synth)
    assert upload(client, admin, batch["id"], ("three.pdf", pdf)).status_code == 201
    drain(client)
    a, b, c = listed(client, admin, batch["id"])
    assert [d["pages"] for d in (a, b, c)] == [[0, 0], [1, 1], [2, 2]]
    detail = current(client, admin, b["id"])
    assert [x["id"] for x in detail["file_parts"]] == [a["id"], b["id"], c["id"]]
    assert [x["invoice_number"] for x in detail["file_parts"]] == [s.number for s in specs]
    # a value typed before belongs to the old division
    assert edit(client, admin, b["id"], changes={"document.po_number": "PO-7"}).status_code == 200
    b = current(client, admin, b["id"])
    c_version = c["version"]

    r = join(client, admin, b, a)
    assert r.status_code == 200, r.text
    assert r.json()["document"]["status"] == "queued" and r.json()["document"]["pages"] == [0, 1]
    assert client.get(f"/api/documents/{a['id']}", headers=auth(admin)).status_code == 404
    drain(client)
    whole, c = listed(client, admin, batch["id"])
    assert whole["id"] == b["id"] and whole["pages"] == [0, 1] and whole["pages_fixed"] is True
    assert [whole["part_index"], c["part_index"]] == [0, 1]
    assert c["version"] == c_version, "a colleague's open invoice did not change"
    joined = current(client, admin, whole["id"])
    assert len(joined["extraction"]["items"]) == len(specs[0].items) + len(specs[1].items), "both pages, undivided"
    assert joined["extraction"]["document"]["po_number"]["user_value"] is None

    r = act(client, admin, joined, "split", first_page=1)
    assert r.status_code == 200, r.text
    assert r.json()["new_document"]["pages"] == [1, 1]
    drain(client)
    docs = listed(client, admin, batch["id"])
    assert [d["pages"] for d in docs] == [[0, 0], [1, 1], [2, 2]]
    assert [d["part_index"] for d in docs] == [0, 1, 2]
    assert [d["invoice_number"] for d in docs] == [s.number for s in specs]
    for d in docs:  # the parts are not taken for copies of each other
        kinds = [x["kind"] for x in current(client, admin, d["id"])["duplicate_candidates"]]
        assert "exact_file" not in kinds and "accounting" not in kinds, kinds
    assert client.get(f"/api/documents/{docs[1]['id']}/pages/1", headers=auth(admin)).status_code == 200
    actions = [x["action"] for x in client.get("/api/audit", headers=auth(admin)).json()]
    assert {"document.split", "document.joined", "document.joined_away"} <= set(actions)
    # the file stays until its last invoice is deleted
    for d in listed(client, admin, batch["id"]):
        assert client.get(f"/api/documents/{d['id']}/file", headers=auth(admin)).status_code == 200


def test_what_cannot_be_split_or_joined(client: TestClient, synth: ModuleType, three: tuple[list[Any], bytes]) -> None:
    _, pdf = three
    admin = setup_admin(client)
    _, batch = company_and_batch(client, admin, synth)
    for name in ("one.pdf", "two.pdf"):
        assert upload(client, admin, batch["id"], (name, pdf)).status_code == 201
    drain(client)
    docs = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"]
    one = sorted((d for d in docs if d["original_name"] == "one.pdf"), key=lambda d: d["pages"][0])
    two = sorted((d for d in docs if d["original_name"] == "two.pdf"), key=lambda d: d["pages"][0])
    a, b, c = one
    assert len(two) == 3
    for page in (1, 5):  # outside this one-page invoice
        assert_error(act(client, admin, b, "split", first_page=page), 422, "invalid_page")
    assert_error(join(client, admin, a, c), 422, "not_adjacent")
    assert_error(join(client, admin, a, a), 422, "not_adjacent")
    assert_error(join(client, admin, a, two[1]), 422, "not_adjacent")  # the same file, but another upload of it
    assert_error(join(client, admin, a, {**b, "version": b["version"] + 1}), 409, "stale")
    assert_error(join(client, admin, {**a, "version": a["version"] + 1}, b), 409, "stale")
    assert act(client, admin, b, "reject", reason="not ours").status_code == 200
    b = current(client, admin, b["id"])
    r = join(client, admin, a, b)
    assert_error(r, 409, "invalid_state")
    assert "page 2" in r.json()["detail"]["message"] and "Reopen" in r.json()["detail"]["message"]
    assert act(client, admin, b, "reopen").status_code == 200
    b = current(client, admin, b["id"])
    assert client.post(f"/api/batches/{batch['id']}/pause", headers=auth(admin)).status_code == 200
    assert_error(join(client, admin, a, b), 409, "batch_closed")
    assert [d["pages"] for d in listed(client, admin, batch["id"]) if d["original_name"] == "one.pdf"] == [
        [0, 0],
        [1, 1],
        [2, 2],
    ]


def test_files_read_before_this_version(client: TestClient, synth: ModuleType, three: tuple[list[Any], bytes]) -> None:
    """They carry no file id. Their parts are found by batch and content, unless that file was uploaded twice."""
    _, pdf = three
    admin = setup_admin(client)
    _, batch = company_and_batch(client, admin, synth)
    assert upload(client, admin, batch["id"], ("old.pdf", pdf)).status_code == 201
    drain(client)

    def forget() -> None:
        with client.app_state.sessionmaker() as db:  # type: ignore[attr-defined]
            db.execute(update(Document).values(file_id=None))
            db.commit()

    forget()
    a = listed(client, admin, batch["id"])[0]
    assert len(current(client, admin, a["id"])["file_parts"]) == 3
    assert upload(client, admin, batch["id"], ("old-again.pdf", pdf)).status_code == 201
    drain(client)
    forget()
    assert [x["id"] for x in current(client, admin, a["id"])["file_parts"]] == [a["id"]]
