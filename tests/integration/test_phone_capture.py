"""Phone capture: QR sessions, the encrypted phone protocol, and what reaches the batch.

The phone side is played by a TestClient on the capture app, sending envelopes sealed exactly as the phone page
does (the byte-for-byte vector below is also checked by apps/capture-page/test/capture.test.ts).
"""

from __future__ import annotations

import io
import json
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path
from types import ModuleType
from typing import Any
from urllib.parse import urlsplit

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

pytest.importorskip("local_api")

from local_api.app import create_app
from local_api.capture import open_envelope, seal, unb64url
from local_api.capture_app import create_capture_app
from local_api.config import Settings, capture_host_problem
from local_api.db import AuditLog, CapturePage, CaptureSession, Document

ADMIN_PW = "Correct-Horse-42"
HOST = "192.168.1.20"
PHONE = ("192.168.1.57", 50123)


@pytest.fixture
def settings(tmp_path: Path, license_kit: Any) -> Settings:
    from license_agent.licence import LicenseStore

    s = Settings(
        data_dir=tmp_path / "data",
        run_worker=False,
        allowed_hosts=["testserver", "127.0.0.1"],
        license_keyring_path=str(license_kit.keyring_path),
        license_allow_test_keys=True,
        capture_host=HOST,
    )
    store = LicenseStore(s.data_dir)
    store.save_token(license_kit.issue(store.installation_id(), seats=3))
    return s


@pytest.fixture
def desk(settings: Settings) -> Iterator[TestClient]:
    app = create_app(settings)
    with TestClient(app) as c:
        c.app_state = app.state.ip  # type: ignore[attr-defined]
        yield c


def phone_client(desk: TestClient, client: tuple[str, int] = PHONE) -> TestClient:
    cap = create_capture_app(desk.app_state)  # type: ignore[attr-defined]
    return TestClient(cap, base_url=f"http://{HOST}:8766", client=client)


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def admin_and_company(desk: TestClient) -> tuple[str, str]:
    r = desk.post("/api/setup", json={"username": "admin", "display_name": "Firm Admin", "password": ADMIN_PW})
    assert r.status_code == 201, r.text
    token = r.json()["token"]
    c = desk.post("/api/companies", headers=auth(token), json={"name": "Shree Ganesh Traders"})
    assert c.status_code == 201, c.text
    return token, c.json()["id"]


class Phone:
    """What the phone page does: read token and key from the QR address, count requests, seal each one."""

    def __init__(self, http: TestClient, url: str) -> None:
        parts = urlsplit(url)
        assert parts.fragment.startswith("k=")
        self.http, self.path = http, parts.path
        self.token = parts.path.rsplit("/", 1)[1]
        self.key = unb64url(parts.fragment[2:])
        self.seq = 0

    def state(self) -> Any:
        return self.http.get(f"{self.path}/state")

    def op(
        self, header: dict[str, Any], payload: bytes = b"", *, seq: int | None = None, key: bytes | None = None
    ) -> Any:
        if seq is None:
            self.seq += 1
            seq = self.seq
        body = seal(key or self.key, seq, header, payload)
        return self.http.post(f"{self.path}/op", content=body, headers={"X-Capture-Seq": str(seq)})


@pytest.fixture(scope="module")
def invoice_jpeg(tmp_path_factory: pytest.TempPathFactory) -> bytes:
    """A synthetic invoice rasterised at 200 dpi, as JPEG: sharp enough to pass the photo check."""
    import importlib.util
    import sys

    root = Path(__file__).resolve().parents[2] / "tests" / "synthetic-invoices"
    spec = importlib.util.spec_from_file_location("synthetic_generate_capture", root / "generate.py")
    assert spec and spec.loader
    synth: ModuleType = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = synth
    spec.loader.exec_module(synth)
    tmp = tmp_path_factory.mktemp("capture")
    s = synth.build_corpus(4, 4242)[0]
    pdf, png = tmp / "inv.pdf", tmp / "inv.png"
    synth.render(s, pdf)
    synth.rasterize(pdf, png)
    ok, buf = cv2.imencode(".jpg", cv2.imread(str(png)), [cv2.IMWRITE_JPEG_QUALITY, 92])
    assert ok
    return buf.tobytes()


def blurred(jpeg: bytes, sigma: float) -> bytes:
    img = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
    ok, buf = cv2.imencode(".jpg", cv2.GaussianBlur(img, (0, 0), sigma), [cv2.IMWRITE_JPEG_QUALITY, 92])
    assert ok
    return buf.tobytes()


def start(desk: TestClient, token: str, company_id: str) -> dict[str, Any]:
    r = desk.post("/api/capture-sessions", headers=auth(token), json={"company_id": company_id})
    assert r.status_code == 201, r.text
    return r.json()


# ------------------------------------------------------------------------------------------ protocol
def test_envelope_matches_the_phone_page_byte_for_byte() -> None:
    key = bytes(range(32))
    nonce = bytes.fromhex("a0a1a2a3a4a5a6a7a8a9aaab")
    vector = "a0a1a2a3a4a5a6a7a8a9aaabe6187c3c3ee963dc160ce8bd2540e2ae11cb3c32efb6406f70b82cdbabace6137c6a53230f5f23f6"
    assert seal(key, 7, {"action": "page"}, b"\x01\x02\x03", nonce).hex() == vector
    assert open_envelope(key, 7, bytes.fromhex(vector)) == ({"action": "page"}, b"\x01\x02\x03")


def test_capture_address_must_be_a_private_office_address() -> None:
    assert capture_host_problem("192.168.1.20") is None
    assert capture_host_problem("10.0.4.2") is None
    assert capture_host_problem("fd12:3456::1") is None
    for bad in ("0.0.0.0", "127.0.0.1", "::1", "8.8.8.8", "server.local", "::"):
        assert capture_host_problem(bad), bad


def test_capture_is_off_unless_configured(tmp_path: Path, license_kit: Any) -> None:
    from license_agent.licence import LicenseStore

    s = Settings(
        data_dir=tmp_path / "d",
        run_worker=False,
        allowed_hosts=["testserver"],
        license_keyring_path=str(license_kit.keyring_path),
        license_allow_test_keys=True,
    )
    store = LicenseStore(s.data_dir)
    store.save_token(license_kit.issue(store.installation_id(), seats=3))
    with TestClient(create_app(s)) as c:
        token, company = admin_and_company(c)
        assert c.get("/api/capture/config", headers=auth(token)).json()["enabled"] is False
        assert c.get("/api/capture/network", headers=auth(token)).json() == {"wifi_name": None}
        r = c.post("/api/capture-sessions", headers=auth(token), json={"company_id": company})
        assert r.status_code == 409 and r.json()["detail"]["code"] == "capture_disabled"


def test_the_wifi_name_of_the_capture_address_is_shown(desk: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    from local_api import office_network

    asked: list[str] = []

    def fake(address: str) -> str | None:
        asked.append(address)
        return "Sharma & Co Office"

    monkeypatch.setattr(office_network, "lookup", fake)
    monkeypatch.setattr(office_network, "wifi_names", office_network.WifiNameCache())
    token, _ = admin_and_company(desk)
    assert desk.get("/api/capture/network").status_code == 401
    r = desk.get("/api/capture/network", headers=auth(token))
    assert r.status_code == 200 and r.json() == {"wifi_name": "Sharma & Co Office"}
    assert asked == [HOST]
    desk.get("/api/capture/network", headers=auth(token))
    assert asked == [HOST]  # cached
    # not stored anywhere: the audit log never sees it
    with desk.app_state.sessionmaker() as db:  # type: ignore[attr-defined]
        assert not [a for a in db.query(AuditLog).all() if "Sharma & Co Office" in json.dumps(a.details or {})]


# ------------------------------------------------------------------------------------------ the whole flow
def test_photos_become_one_invoice_in_a_new_batch(desk: TestClient, invoice_jpeg: bytes) -> None:
    token, company = admin_and_company(desk)
    cfg = desk.get("/api/capture/config", headers=auth(token)).json()
    assert cfg["enabled"] is True and cfg["encrypted_transport"] is False
    s = start(desk, token, company)
    assert s["status"] == "open" and s["phone_connected"] is False
    assert s["qr"].startswith("data:image/png;base64,")
    url = urlsplit(s["url"])
    assert url.scheme == "http" and url.hostname == HOST and url.port == 8766

    phone = Phone(phone_client(desk), s["url"])
    page = phone.http.get(phone.path)
    assert page.status_code == 200 and "text/html" in page.headers["content-type"]
    assert "script-src 'self'" in page.headers["content-security-policy"]
    assert page.headers["referrer-policy"] == "no-referrer"
    assert phone.http.get("/c/assets/capture.js").status_code == 200
    st = phone.state().json()
    assert st["status"] == "open" and st["last_seq"] == 0 and st["seconds_left"] > 0

    first = phone.op({"action": "page"}, invoice_jpeg)
    assert first.status_code == 200, first.text
    assert first.json()["ok"] is True, first.json()
    second = phone.op({"action": "page"}, invoice_jpeg)
    assert second.status_code == 200
    assert desk.get(f"/api/capture-sessions/{s['id']}", headers=auth(token)).json()["phone_connected"] is True

    done = phone.op({"action": "finish", "page_ids": [first.json()["page_id"], second.json()["page_id"]]})
    assert done.status_code == 200, done.text
    assert done.json()["invoice"] == 1 and done.json()["state"]["pending"] == []

    view = desk.get(f"/api/capture-sessions/{s['id']}", headers=auth(token)).json()
    assert [i["status"] for i in view["invoices"]] == ["queued"]
    assert view["invoices"][0]["name"].endswith("#1 (2 pages)")
    st_ = desk.app_state  # type: ignore[attr-defined]
    with st_.sessionmaker() as db:
        doc = db.get(Document, done.json()["document_id"])
        assert doc.source == "phone" and doc.capture_session_id == s["id"] and doc.file_kind == "tiff"
        assert doc.batch_id == s["batch_id"]
        from PIL import Image

        with Image.open(doc.stored_path) as im:
            assert im.n_frames == 2
        actions = [a.action for a in db.query(AuditLog).order_by(AuditLog.id)]
        assert {"capture.session_started", "capture.phone_connected", "capture.invoice_received"} <= set(actions)
        dumped = json.dumps([a.details for a in db.query(AuditLog)])
        assert phone.token not in dumped and s["url"] not in dumped  # no secrets in the audit log
    # the photos waiting on the server were moved into the document
    assert not any((st_.settings.capture_dir / s["id"]).glob("*"))

    ended = phone.op({"action": "end"})
    assert ended.status_code == 200
    assert desk.get(f"/api/capture-sessions/{s['id']}", headers=auth(token)).json()["status"] == "closed"
    assert phone.state().json()["status"] == "closed"
    assert phone.op({"action": "page"}, invoice_jpeg).status_code == 410


def test_single_photo_is_kept_as_sent(desk: TestClient, invoice_jpeg: bytes) -> None:
    token, company = admin_and_company(desk)
    phone = Phone(phone_client(desk), start(desk, token, company)["url"])
    pid = phone.op({"action": "page"}, invoice_jpeg).json()["page_id"]
    doc_id = phone.op({"action": "finish", "page_ids": [pid]}).json()["document_id"]
    with desk.app_state.sessionmaker() as db:  # type: ignore[attr-defined]
        doc = db.get(Document, doc_id)
        assert Path(doc.stored_path).read_bytes() == invoice_jpeg and doc.file_kind == "jpeg"


# ------------------------------------------------------------------------------------------ photo advice
def test_several_photos_sent_as_separate_invoices(desk: TestClient, invoice_jpeg: bytes) -> None:
    """What the phone does when several photos are chosen at once as one invoice each: each photo is sent and
    finished on its own, while the invoice being put together on screen keeps its page."""
    token, company = admin_and_company(desk)
    s = start(desk, token, company)
    phone = Phone(phone_client(desk), s["url"])
    st = phone.state().json()
    assert st["max_invoices"] == 50 and st["max_pages"] == 10
    in_progress = phone.op({"action": "page"}, invoice_jpeg).json()["page_id"]
    for n in (1, 2, 3):
        pid = phone.op({"action": "page"}, invoice_jpeg).json()["page_id"]
        done = phone.op({"action": "finish", "page_ids": [pid]})
        assert done.status_code == 200, done.text
        assert done.json()["invoice"] == n
        assert [p["id"] for p in done.json()["state"]["pending"]] == [in_progress]
    view = desk.get(f"/api/capture-sessions/{s['id']}", headers=auth(token)).json()
    assert len(view["invoices"]) == 3
    assert not any(i["name"].endswith("pages)") for i in view["invoices"])  # one page each


def test_a_code_takes_at_most_max_invoices(desk: TestClient, invoice_jpeg: bytes) -> None:
    token, company = admin_and_company(desk)
    desk.app_state.settings.capture_max_invoices = 2  # type: ignore[attr-defined]
    phone = Phone(phone_client(desk), start(desk, token, company)["url"])
    for _ in range(2):
        pid = phone.op({"action": "page"}, invoice_jpeg).json()["page_id"]
        assert phone.op({"action": "finish", "page_ids": [pid]}).status_code == 200
    pid = phone.op({"action": "page"}, invoice_jpeg).json()["page_id"]
    full = phone.op({"action": "finish", "page_ids": [pid]})
    assert full.status_code == 409 and full.json()["detail"]["code"] == "session_full"
    assert phone.op({"action": "delete", "page_id": pid}).status_code == 200


def test_blurred_photo_is_flagged_for_a_retake(desk: TestClient, invoice_jpeg: bytes) -> None:
    token, company = admin_and_company(desk)
    phone = Phone(phone_client(desk), start(desk, token, company)["url"])
    r = phone.op({"action": "page"}, blurred(invoice_jpeg, 6))
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False and "blurry" in [p["code"] for p in body["problems"]]
    assert all(p["message"] for p in body["problems"])
    # the advice survives a reload of the phone page, and the desktop sees it too
    assert phone.state().json()["pending"][0]["problems"][0]["code"] == "blurry"
    s = desk.get("/api/capture-sessions", headers=auth(token))
    assert s.status_code in (404, 405)  # no listing of everyone's sessions


def test_retake_removes_the_old_photo(desk: TestClient, invoice_jpeg: bytes) -> None:
    token, company = admin_and_company(desk)
    phone = Phone(phone_client(desk), start(desk, token, company)["url"])
    pid = phone.op({"action": "page"}, invoice_jpeg).json()["page_id"]
    assert phone.op({"action": "delete", "page_id": pid}).status_code == 200
    assert phone.state().json()["pending"] == []
    r = phone.op({"action": "finish", "page_ids": [pid]})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "pages_changed"


def test_not_a_photo_is_refused(desk: TestClient) -> None:
    token, company = admin_and_company(desk)
    phone = Phone(phone_client(desk), start(desk, token, company)["url"])
    r = phone.op({"action": "page"}, b"%PDF-1.7 not a photo")
    assert r.status_code == 415 and r.json()["detail"]["code"] == "not_a_photo"


# ------------------------------------------------------------------------------------------ security
def test_replays_wrong_keys_and_other_phones_are_refused(desk: TestClient, invoice_jpeg: bytes) -> None:
    token, company = admin_and_company(desk)
    s = start(desk, token, company)
    phone = Phone(phone_client(desk), s["url"])
    assert phone.op({"action": "page"}, invoice_jpeg).status_code == 200  # seq 1
    # the same request again, or an older number
    assert phone.op({"action": "page"}, invoice_jpeg, seq=1).json()["detail"]["code"] == "replayed"
    # a second phone that saw the QR code over someone's shoulder
    other = Phone(phone_client(desk, ("192.168.1.99", 40000)), s["url"])
    other.seq = 5
    r = other.op({"action": "page"}, invoice_jpeg)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "other_phone"
    # someone on the Wi-Fi who learnt the address but not the key: five tries and the code is locked
    for _ in range(5):
        r = phone.op({"action": "page"}, invoice_jpeg, key=bytes(32))
        assert r.status_code in (400, 410)
    assert phone.state().json()["status"] == "locked"
    assert phone.op({"action": "page"}, invoice_jpeg).status_code == 410
    with desk.app_state.sessionmaker() as db:  # type: ignore[attr-defined]
        assert db.query(CapturePage).count() == 0  # its photos were deleted


def test_unknown_or_malformed_tokens(desk: TestClient) -> None:
    http = phone_client(desk)
    assert http.get("/c/" + "A" * 43 + "/state").status_code == 404
    assert http.get("/c/short").status_code == 404
    assert http.get("/c/assets/../app.py").status_code == 404
    assert http.post("/c/" + "A" * 43 + "/op", content=b"x", headers={"X-Capture-Seq": "1"}).status_code == 404


def test_capture_listener_serves_nothing_else(desk: TestClient) -> None:
    http = phone_client(desk)
    for path in ("/api/health", "/api/companies", "/api/documents", "/docs", "/openapi.json", "/"):
        assert http.get(path).status_code == 404, path
    wrong_host = TestClient(create_capture_app(desk.app_state), base_url="http://evil.example:8766")  # type: ignore[attr-defined]
    assert wrong_host.get("/c/" + "A" * 43).status_code == 400


def test_codes_expire_when_idle_and_one_code_per_person(desk: TestClient, invoice_jpeg: bytes) -> None:
    token, company = admin_and_company(desk)
    s = start(desk, token, company)
    phone = Phone(phone_client(desk), s["url"])
    assert phone.op({"action": "page"}, invoice_jpeg).status_code == 200
    with desk.app_state.sessionmaker() as db:  # type: ignore[attr-defined]
        row = db.get(CaptureSession, s["id"])
        row.last_activity_at = row.last_activity_at - timedelta(minutes=row.idle_minutes + 1)
        db.commit()
    assert phone.state().json()["status"] == "expired"
    assert phone.op({"action": "page"}, invoice_jpeg).status_code == 410
    assert desk.get(f"/api/capture-sessions/{s['id']}", headers=auth(token)).json()["closed_reason"] == "idle"
    # a new code closes the person's previous one
    a = start(desk, token, company)
    b = start(desk, token, company)
    assert desk.get(f"/api/capture-sessions/{a['id']}", headers=auth(token)).json()["closed_reason"] == "replaced"
    assert desk.get(f"/api/capture-sessions/{b['id']}", headers=auth(token)).json()["status"] == "open"


def test_sessions_are_private_to_their_owner(desk: TestClient) -> None:
    token, company = admin_and_company(desk)
    s = start(desk, token, company)
    desk.post(
        "/api/users",
        headers=auth(token),
        json={"username": "ravi", "display_name": "Ravi", "role": "user", "password": "Temp-Pass-991"},
    )
    tok = desk.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"}).json()["token"]
    desk.post(
        "/api/auth/change-password",
        headers=auth(tok),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    tok = desk.post("/api/auth/login", json={"username": "ravi", "password": "Kite-Run-Pass-7"}).json()["token"]
    assert desk.get(f"/api/capture-sessions/{s['id']}", headers=auth(tok)).status_code == 404
    assert desk.post(f"/api/capture-sessions/{s['id']}/close", headers=auth(tok)).status_code == 404
    # the owner can close it from the computer
    r = desk.post(f"/api/capture-sessions/{s['id']}/close", headers=auth(token))
    assert r.json()["status"] == "closed" and r.json()["closed_reason"] == "closed_on_computer"


def test_a_new_upload_takes_the_name_given_with_the_code(desk: TestClient) -> None:
    token, company = admin_and_company(desk)
    h = auth(token)
    r = desk.post("/api/capture-sessions", headers=h, json={"company_id": company, "batch_name": " April bills "})
    assert r.status_code == 201, r.text
    names = {b["id"]: b["name"] for b in desk.get(f"/api/companies/{company}/batches", headers=h).json()}
    assert names[r.json()["batch_id"]] == "April bills"


def test_large_upload_is_cut_off(desk: TestClient) -> None:
    token, company = admin_and_company(desk)
    phone = Phone(phone_client(desk), start(desk, token, company)["url"])
    limit = desk.app_state.settings.capture_max_photo_mb  # type: ignore[attr-defined]
    r = phone.op({"action": "page"}, b"\xff" * (limit * 1024 * 1024 + 70 * 1024))
    assert r.status_code == 413


def test_photo_metadata_is_not_needed(invoice_jpeg: bytes) -> None:
    """The phone strips EXIF by re-encoding; the server reads a plain JPEG without it."""
    from invoice_engine.capture import check_photo, load_photo

    gray = load_photo(invoice_jpeg)
    assert gray.ndim == 2 and check_photo(gray).ok
    assert io.BytesIO(invoice_jpeg).getbuffer().nbytes > 0


# ------------------------------------------------------------------------------------------ chosen time, second factor
def test_the_person_chooses_how_long_the_code_works(desk: TestClient) -> None:
    from datetime import datetime

    token, company = admin_and_company(desk)
    cfg = desk.get("/api/capture/config", headers=auth(token)).json()
    assert cfg["minute_choices"] == [5, 10, 15, 30] and cfg["default_minutes"] == 15
    assert cfg["code_required"] is False
    r = desk.post("/api/capture-sessions", headers=auth(token), json={"company_id": company, "minutes": 5})
    assert r.status_code == 201, r.text
    s = r.json()
    left = datetime.fromisoformat(s["ends_at"]) - datetime.fromisoformat(s["created_at"])
    assert timedelta(minutes=4, seconds=59) <= left <= timedelta(minutes=5, seconds=1)
    with desk.app_state.sessionmaker() as db:  # type: ignore[attr-defined]
        assert db.get(CaptureSession, s["id"]).idle_minutes == 5
    # the whole chosen time counts, not only the server's idle limit (10 minutes here)
    r = desk.post("/api/capture-sessions", headers=auth(token), json={"company_id": company, "minutes": 30})
    s = r.json()
    left = datetime.fromisoformat(s["ends_at"]) - datetime.fromisoformat(s["created_at"])
    assert left >= timedelta(minutes=29, seconds=59)
    # never longer than the server allows
    r = desk.post("/api/capture-sessions", headers=auth(token), json={"company_id": company, "minutes": 31})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "capture_too_long"
    assert r.json()["detail"]["max_minutes"] == 30
    audit = desk.get("/api/audit", headers=auth(token), params={"action": "capture.session_started"}).json()
    assert [e["details"]["minutes"] for e in audit][:2] == [30, 5]


def test_with_two_step_on_the_qr_needs_a_fresh_code(desk: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    import local_api.security as security
    import pyotp

    clock = [1_800_000_015.0]  # mid-step: no 30-second boundary falls inside the test
    monkeypatch.setattr(security, "time", type("T", (), {"time": staticmethod(lambda: clock[0])}))
    token, company = admin_and_company(desk)
    secret = desk.post("/api/auth/totp/setup", headers=auth(token)).json()["secret"]
    totp = pyotp.TOTP(secret)
    assert desk.post("/api/auth/totp/enable", headers=auth(token), json={"code": totp.at(clock[0])}).status_code == 200
    assert desk.get("/api/capture/config", headers=auth(token)).json()["code_required"] is True

    def ask(**body: Any) -> Any:
        return desk.post("/api/capture-sessions", headers=auth(token), json={"company_id": company, **body})

    r = ask()
    assert r.status_code == 403 and r.json()["detail"]["code"] == "totp_code_required"
    r = ask(code="000000")
    assert r.status_code == 422 and r.json()["detail"]["code"] == "invalid_code"
    # the code used to switch two-step on cannot be used again
    r = ask(code=totp.at(clock[0]))
    assert r.status_code == 422 and r.json()["detail"]["code"] == "invalid_code"
    with desk.app_state.sessionmaker() as db:  # type: ignore[attr-defined]
        assert db.query(CaptureSession).count() == 0  # no code was made, and no batch
    assert desk.get(f"/api/companies/{company}/batches", headers=auth(token)).json() == []
    clock[0] += 30
    code = totp.at(clock[0])
    r = ask(code=code, minutes=10)
    assert r.status_code == 201 and r.json()["qr"].startswith("data:image/png;base64,"), r.text
    # each code shows one QR code
    r = ask(code=code)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "invalid_code"
    # wrong codes count towards the lockout (the good code above reset the count to the one replay since); at the
    # limit the account is locked and every session signed out
    for _ in range(desk.app_state.settings.lockout_attempts - 2):  # type: ignore[attr-defined]
        assert ask(code="123456").status_code == 422
    assert desk.get("/api/auth/me", headers=auth(token)).status_code == 200
    assert ask(code="123456").status_code == 422
    assert desk.get("/api/auth/me", headers=auth(token)).status_code == 401
    r = desk.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW})
    assert r.status_code == 423 and r.json()["detail"]["code"] == "account_locked", r.text


def test_codes_close_when_someone_is_taken_off_the_company(desk: TestClient) -> None:
    token, company = admin_and_company(desk)
    r = desk.post(
        "/api/users",
        headers=auth(token),
        json={
            "username": "ravi",
            "display_name": "Ravi",
            "role": "user",
            "password": "Temp-Pass-991",
            "company_ids": [company],
        },
    )
    ravi_id = r.json()["id"]
    tok = desk.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"}).json()["token"]
    desk.post(
        "/api/auth/change-password",
        headers=auth(tok),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    s = start(desk, tok, company)
    other = desk.post("/api/companies", headers=auth(token), json={"name": "Other Traders"}).json()["id"]
    r = desk.post("/api/capture-sessions", headers=auth(tok), json={"company_id": other})
    assert r.status_code == 404  # no QR code for a company he does not work on
    assert desk.patch(f"/api/users/{ravi_id}", headers=auth(token), json={"company_ids": []}).status_code == 200
    got = desk.get(f"/api/capture-sessions/{s['id']}", headers=auth(tok)).json()
    assert got["status"] == "closed" and got["closed_reason"] == "access_removed"
