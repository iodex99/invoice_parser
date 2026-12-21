"""End-to-end tests of the firm-local API: setup, sign-in, roles, upload -> extraction -> review -> export."""

from __future__ import annotations

import codecs
import hashlib
import io
import json
from collections.abc import Iterator
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from types import ModuleType
from typing import Any
from zoneinfo import ZoneInfo

import pyotp
import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook

pytest.importorskip("local_api")

from local_api.app import create_app
from local_api.config import Settings
from local_api.processing import run_worker_once

ADMIN_PW = "Correct-Horse-42"


@pytest.fixture
def settings(tmp_path: Path, license_kit: Any) -> Settings:
    from license_agent.licence import LicenseStore

    s = Settings(
        data_dir=tmp_path / "data",
        run_worker=False,
        allowed_hosts=["testserver", "127.0.0.1"],
        license_keyring_path=str(license_kit.keyring_path),
        license_allow_test_keys=True,
    )
    store = LicenseStore(s.data_dir)
    store.save_token(license_kit.issue(store.installation_id(), seats=3))
    return s


@pytest.fixture
def client(settings: Settings) -> Iterator[TestClient]:
    app = create_app(settings)
    with TestClient(app) as c:
        c.app_state = app.state.ip  # type: ignore[attr-defined]
        yield c


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def setup_admin(c: TestClient) -> str:
    r = c.post("/api/setup", json={"username": "admin", "display_name": "Firm Admin", "password": ADMIN_PW})
    assert r.status_code == 201, r.text
    return r.json()["token"]


def drain(c: TestClient) -> int:
    st = c.app_state  # type: ignore[attr-defined]
    n = 0
    with st.sessionmaker() as db:
        while run_worker_once(db, st.settings, None, st.box):
            n += 1
    return n


# ------------------------------------------------------------------------------------------ auth
def test_first_run_setup_and_login(client: TestClient) -> None:
    assert client.get("/api/health").json()["setup_required"] is True
    r = client.post("/api/setup", json={"username": "admin", "display_name": "A", "password": "short"})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "weak_password"
    token = setup_admin(client)
    assert client.get("/api/health").json()["setup_required"] is False
    # setup is one-time
    r = client.post("/api/setup", json={"username": "other", "display_name": "B", "password": ADMIN_PW})
    assert r.status_code == 409
    me = client.get("/api/auth/me", headers=auth(token)).json()
    assert me["role"] == "firm_admin" and "manage_users" in me["permissions"]
    # unknown fields are rejected, and the password is not echoed back in the error
    r = client.post("/api/auth/login", json={"username": "admin", "password": "Secret-Value-123", "extra": 1})
    assert r.status_code == 422 and "Secret-Value-123" not in r.text
    assert client.get("/api/auth/me").status_code == 401
    r = client.post("/api/auth/logout", headers=auth(token))
    assert r.status_code == 204
    assert client.get("/api/auth/me", headers=auth(token)).status_code == 401


def test_lockout_after_failed_attempts(client: TestClient) -> None:
    setup_admin(client)
    for _ in range(5):
        r = client.post("/api/auth/login", json={"username": "admin", "password": "wrong-password-x"})
        assert r.status_code == 401
    r = client.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW})
    assert r.status_code == 423 and r.json()["detail"]["code"] == "account_locked"
    # unknown users get the same generic answer as a wrong password
    r = client.post("/api/auth/login", json={"username": "nobody", "password": "whatever-123"})
    assert r.status_code == 401 and r.json()["detail"]["code"] == "invalid_credentials"


def test_roles_and_forced_password_change(client: TestClient) -> None:
    admin = setup_admin(client)
    r = client.post(
        "/api/users",
        headers=auth(admin),
        json={"username": "ravi", "display_name": "Ravi", "role": "user", "password": "Temp-Pass-991"},
    )
    assert r.status_code == 201
    uid = r.json()["id"]
    tok = client.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"}).json()["token"]
    r = client.get("/api/companies", headers=auth(tok))
    assert r.status_code == 403 and r.json()["detail"]["code"] == "password_change_required"
    r = client.post(
        "/api/auth/change-password",
        headers=auth(tok),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    assert r.status_code == 204
    assert client.get("/api/companies", headers=auth(tok)).status_code == 200
    # staff do the daily work, including adding client companies; running the installation stays with the admin
    assert client.post("/api/companies", headers=auth(tok), json={"name": "X"}).status_code == 201
    assert client.get("/api/users", headers=auth(tok)).status_code == 403
    assert client.post("/api/backups", headers=auth(tok)).status_code == 403
    assert client.get("/api/audit", headers=auth(tok)).status_code == 403
    assert set(client.get("/api/auth/me", headers=auth(tok)).json()["permissions"]) == {
        "upload",
        "review",
        "approve",
        "export",
        "view",
        "manage_companies",
    }
    # staff see whether payment is due, but not the licence's identifiers
    assert set(client.get("/api/license", headers=auth(tok)).json()) == {
        "state",
        "read_only",
        "message",
        "valid_until",
        "grace_until",
    }
    assert "installation_id" in client.get("/api/license", headers=auth(admin)).json()
    # the last Firm Admin cannot be demoted or deactivated
    admin_id = client.get("/api/auth/me", headers=auth(admin)).json()["id"]
    r = client.patch(f"/api/users/{admin_id}", headers=auth(admin), json={"role": "reviewer"})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "last_admin"
    # deactivating a user ends their sessions
    assert client.patch(f"/api/users/{uid}", headers=auth(admin), json={"active": False}).status_code == 200
    assert client.get("/api/auth/me", headers=auth(tok)).status_code == 401


def test_deleting_users(client: TestClient) -> None:
    admin = setup_admin(client)

    def make(username: str) -> str:
        r = client.post(
            "/api/users",
            headers=auth(admin),
            json={"username": username, "display_name": username.title(), "role": "user", "password": "Temp-Pass-991"},
        )
        assert r.status_code == 201, r.text
        return str(r.json()["id"])

    # an account with no work recorded against it is removed outright, and its sessions end
    unused = make("ravi")
    tok = client.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"}).json()["token"]
    r = client.delete(f"/api/users/{unused}", headers=auth(admin))
    assert r.status_code == 200 and r.json()["kept_for_history"] is False
    assert client.get("/api/auth/me", headers=auth(tok)).status_code == 401
    assert all(u["id"] != unused for u in client.get("/api/users", headers=auth(admin)).json())

    # one that made a batch is kept for that history under its name, but cannot sign in, is not listed, and its
    # username can be used again
    used = make("asha")
    tok = client.post("/api/auth/login", json={"username": "asha", "password": "Temp-Pass-991"}).json()["token"]
    client.post(
        "/api/auth/change-password",
        headers=auth(tok),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    company = client.post("/api/companies", headers=auth(tok), json={"name": "Acme"}).json()
    assert (
        client.post(f"/api/companies/{company['id']}/batches", headers=auth(tok), json={"name": "B"}).status_code == 201
    )
    r = client.delete(f"/api/users/{used}", headers=auth(admin))
    assert r.status_code == 200 and r.json()["kept_for_history"] is True
    assert client.post("/api/auth/login", json={"username": "asha", "password": "Kite-Run-Pass-7"}).status_code == 401
    assert all(u["id"] != used for u in client.get("/api/users", headers=auth(admin)).json())
    assert client.patch(f"/api/users/{used}", headers=auth(admin), json={"active": True}).status_code == 404
    assert client.delete(f"/api/users/{used}", headers=auth(admin)).status_code == 404
    make("asha")  # the username is free again
    actions = [a["action"] for a in client.get("/api/audit", headers=auth(admin)).json()]
    assert actions.count("user.deleted") == 2

    # nobody deletes their own account, or the last Firm Admin
    admin_id = client.get("/api/auth/me", headers=auth(admin)).json()["id"]
    r = client.delete(f"/api/users/{admin_id}", headers=auth(admin))
    assert r.status_code == 409 and r.json()["detail"]["code"] == "own_account"
    staff = client.post("/api/auth/login", json={"username": "asha", "password": "Temp-Pass-991"}).json()["token"]
    assert client.delete(f"/api/users/{admin_id}", headers=auth(staff)).status_code == 403


def test_totp_and_recovery_codes(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    from types import SimpleNamespace

    import local_api.security as security

    # a fixed server clock: each TOTP code signs in once, so the test must not depend on when a step ends
    clock = [1_800_000_015.0]
    monkeypatch.setattr(security, "time", SimpleNamespace(time=lambda: clock[0]))
    admin = setup_admin(client)
    setup = client.post("/api/auth/totp/setup", headers=auth(admin)).json()
    secret = setup["secret"]
    # the QR code is made on the server and decodes to the setup URI
    import base64

    import cv2
    import numpy as np

    assert setup["qr_png"].startswith("data:image/png;base64,")
    png = np.frombuffer(base64.b64decode(setup["qr_png"].split(",", 1)[1]), np.uint8)
    img = cv2.imdecode(png, cv2.IMREAD_GRAYSCALE)
    # OpenCV's default detector misses about 1 in 20 of these perfectly sharp codes (the codes are valid: the ArUco
    # detector, or the default one on a slightly scaled copy, reads them), which made this test flaky. Try both.
    decoded = next(
        (d for det in (cv2.QRCodeDetectorAruco(), cv2.QRCodeDetector()) if (d := det.detectAndDecode(img)[0])), ""
    )
    assert decoded == setup["uri"] and secret in decoded
    assert client.post("/api/auth/totp/enable", headers=auth(admin), json={"code": "000000"}).status_code == 422
    codes = client.post(
        "/api/auth/totp/enable", headers=auth(admin), json={"code": pyotp.TOTP(secret).at(clock[0])}
    ).json()["recovery_codes"]
    assert len(codes) == 10
    r = client.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW}).json()
    assert r["mfa_required"] is True and "token" not in r
    # the pending MFA token is not a session
    assert client.get("/api/auth/me", headers=auth(r["mfa_token"])).status_code == 401
    clock[0] += 30  # the code used to enable it was spent; the next one signs in
    ok = client.post("/api/auth/mfa", json={"mfa_token": r["mfa_token"], "code": pyotp.TOTP(secret).at(clock[0])})
    assert ok.status_code == 200 and ok.json()["user"]["totp_enabled"]
    # a recovery code works exactly once
    for expected in (200, 401):
        m = client.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW}).json()["mfa_token"]
        assert client.post("/api/auth/mfa", json={"mfa_token": m, "code": codes[0]}).status_code == expected


def test_rejects_foreign_host_header(client: TestClient) -> None:
    r = client.get("/api/health", headers={"Host": "evil.example.com"})
    assert r.status_code == 400


# ------------------------------------------------------------------------------------------ documents
def _company(client: TestClient, token: str, synth: ModuleType) -> dict[str, Any]:
    seller = synth.SELLERS[0]
    r = client.post("/api/companies", headers=auth(token), json={"name": seller.name, "gstins": [seller.gstin]})
    assert r.status_code == 201, r.text
    return r.json()


def _invoices(synth: ModuleType, tmp: Path, n: int) -> list[Path]:
    seller = synth.SELLERS[0]
    specs = [
        s
        for s in synth.build_corpus(30, 4242)
        if s.seller is seller and s.title == "TAX INVOICE" and not s.extra_pages_of_items
    ][:n]
    out = []
    for s in specs:
        p = tmp / f"{s.slug}.pdf"
        synth.render(s, p)
        out.append(p)
    return out


def test_company_validation(client: TestClient) -> None:
    admin = setup_admin(client)
    r = client.post("/api/companies", headers=auth(admin), json={"name": "Bad", "gstins": ["27AAKFS4821M1Z0"]})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "invalid_gstin"
    r = client.post("/api/companies", headers=auth(admin), json={"name": "Ok", "ledger_mapping": {"nope": 1}})
    assert r.status_code == 422


def test_company_update_audits_only_real_changes(client: TestClient) -> None:
    admin = setup_admin(client)
    c = client.post("/api/companies", headers=auth(admin), json={"name": "Acme", "gstins": ["27AAKFS4821M1ZQ"]})
    assert c.status_code == 201, c.text
    c = c.json()
    form = {k: c[k] for k in ("name", "gstins", "aliases", "pans", "state_code", "ledger_mapping", "archived")}
    form["settings"] = c["settings"]

    def updates() -> list[dict[str, Any]]:
        items = client.get("/api/audit", headers=auth(admin), params={"action": "company.updated"}).json()
        return [i for i in items if i["action"] == "company.updated"]

    # saving the form unchanged writes nothing
    same = client.patch(f"/api/companies/{c['id']}", headers=auth(admin), json={**form, "version": c["version"]})
    assert same.status_code == 200 and same.json()["version"] == c["version"]
    assert updates() == []
    # changing one ledger name records just that field
    mapping = {**form["ledger_mapping"], "sales_ledger": "Local Sales {rate}%"}
    r = client.patch(
        f"/api/companies/{c['id']}",
        headers=auth(admin),
        json={**form, "ledger_mapping": mapping, "version": c["version"]},
    )
    assert r.status_code == 200 and r.json()["version"] == c["version"] + 1
    assert r.json()["ledger_mapping"]["sales_ledger"] == "Local Sales {rate}%"
    assert [u["details"]["fields"] for u in updates()] == [["ledger_mapping"]]


def test_upload_review_approve_export(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    company = _company(client, admin, synth)
    pdfs = _invoices(synth, tmp_path, 3)
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "April"}).json()
    files = [("files", (p.name, p.read_bytes(), "application/pdf")) for p in pdfs]
    files.append(("files", ("notes.pdf", b"just some text, not a pdf", "application/pdf")))  # type from content
    files.append(("files", ("dup.pdf", pdfs[0].read_bytes(), "application/pdf")))  # same file again
    r = client.post(f"/api/batches/{batch['id']}/files", headers=auth(admin), files=files)
    assert r.status_code == 201, r.text
    up = r.json()
    assert len(up["accepted"]) == 4 and [x["name"] for x in up["rejected"]] == ["notes.pdf"]

    assert drain(client) == 4
    docs = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"]
    assert len(docs) == 4
    assert all(d["category"] == "sales" for d in docs), [(d["status"], d["status_reason"]) for d in docs]
    dup = next(d for d in docs if d["original_name"] == "dup.pdf")
    assert dup["status"] == "needs_review" and dup["duplicates"] >= 1
    assert "duplicate" in (dup["status_reason"] or "").lower()

    # the review screen gets a rendered page image
    img = client.get(f"/api/documents/{docs[0]['id']}/pages/0", headers=auth(admin))
    assert img.status_code == 200 and img.content[:8] == b"\x89PNG\r\n\x1a\n"

    # optimistic concurrency: an edit against an old version is refused
    d0 = client.get(f"/api/documents/{docs[0]['id']}", headers=auth(admin)).json()
    r = client.patch(
        f"/api/documents/{d0['id']}",
        headers=auth(admin),
        json={"version": d0["version"] - 1, "changes": {"document.po_number": "PO-1"}},
    )
    assert r.status_code == 409 and r.json()["detail"]["code"] == "stale"
    r = client.patch(
        f"/api/documents/{d0['id']}",
        headers=auth(admin),
        json={"version": d0["version"], "changes": {"document.po_number": "PO-77"}},
    )
    assert r.status_code == 200, r.text
    edited = r.json()
    assert edited["extraction"]["document"]["po_number"]["user_value"] == "PO-77"
    assert edited["version"] > d0["version"]
    r = client.patch(
        f"/api/documents/{d0['id']}",
        headers=auth(admin),
        json={"version": edited["version"], "changes": {"__class__.x": 1}},
    )
    assert r.status_code == 422

    # the duplicate is marked as such; the others are approved and exported
    r = client.post(
        f"/api/documents/{dup['id']}/mark-duplicate",
        headers=auth(admin),
        json={"version": dup["version"], "duplicate_of": docs[0]["id"]},
    )
    assert r.status_code == 200 and r.json()["status"] == "duplicate"
    for d in docs:
        if d["id"] == dup["id"]:
            continue
        cur = client.get(f"/api/documents/{d['id']}", headers=auth(admin)).json()
        r = client.post(f"/api/documents/{d['id']}/approve", headers=auth(admin), json={"version": cur["version"]})
        assert r.status_code == 200, r.text
    r = client.post(f"/api/companies/{company['id']}/exports", headers=auth(admin), json={})
    assert r.status_code == 201, r.text
    exp = r.json()
    assert exp["exported"] + exp["excluded"] == 3
    assert exp["summary"]["tally_import_verified"] is False
    # one Excel workbook, which can be downloaded again
    for _ in range(2):
        z = client.get(f"/api/exports/{exp['id']}/download", headers=auth(admin))
        assert z.status_code == 200
        assert z.headers["content-type"].startswith("application/vnd.openxmlformats-officedocument.spreadsheetml")
        assert '.xlsx"' in z.headers["content-disposition"]
        made = datetime.fromisoformat(exp["created_at"]).replace(tzinfo=UTC).astimezone(ZoneInfo("Asia/Kolkata"))
        assert f"_{made:%d-%m-%Y_%H%M}.xlsx" in z.headers["content-disposition"]  # named in IST, not UTC
        assert hashlib.sha256(z.content).hexdigest() == exp["sha256"]
        assert load_workbook(io.BytesIO(z.content))["Accounting Voucher"].max_row > 1
    exported = client.get("/api/documents", headers=auth(admin), params={"status": "exported"}).json()
    assert exported["total"] == exp["exported"]
    # nothing left to export
    assert client.post(f"/api/companies/{company['id']}/exports", headers=auth(admin), json={}).status_code == 409

    # every step was audited and the chain is intact
    assert client.get("/api/audit/verify", headers=auth(admin)).json()["intact"] is True
    actions = {a["action"] for a in client.get("/api/audit", headers=auth(admin)).json()}
    assert {"document.edited", "document.approved", "export.created", "document.marked_duplicate"} <= actions
    dash = client.get("/api/dashboard", headers=auth(admin), params={"company_id": company["id"]}).json()
    assert dash["documents_by_status"].get("duplicate") == 1


def _tally_masters(our_gstin: str) -> bytes:
    """A small synthetic TallyPrime masters export (JSON, UTF-16 with BOM, as Tally writes it)."""

    def led(name: str, parent: str, **kw: Any) -> dict[str, Any]:
        return {"metadata": {"type": "Ledger", "name": name}, "parent": parent, **kw}

    msgs = [
        {"metadata": {"type": "Group", "name": "Sales Accounts", "reservedname": "Sales Accounts"}},
        {"metadata": {"type": "Group", "name": "Duties & Taxes", "reservedname": "Duties & Taxes"}},
        {"metadata": {"type": "TaxUnit", "name": "Registration"}, "gstregnumber": our_gstin},
        led("Sales Account - Local GST", "Sales Accounts"),
        led("Sales Account - Interstate GST", "Sales Accounts"),
        led("CGST", "Duties & Taxes", taxtype="GST", gstdutyhead="CGST"),
        led("SGST", "Duties & Taxes", taxtype="GST", gstdutyhead="SGST/UTGST"),
        led("IGST", "Duties & Taxes", taxtype="GST", gstdutyhead="IGST"),
        {"metadata": {"type": "Voucher Type", "name": "Sales"}, "parent": "Sales", "isactive": True},
    ]
    return codecs.BOM_UTF16_LE + json.dumps({"tallymessage": msgs}).encode("utf-16-le")


def test_company_filled_from_tally_masters(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    seller = synth.SELLERS[0]
    client.post(
        "/api/users",
        headers=auth(admin),
        json={"username": "ravi", "display_name": "Ravi", "role": "user", "password": "Temp-Pass-991"},
    )
    staff = client.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"}).json()["token"]
    client.post(
        "/api/auth/change-password",
        headers=auth(staff),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )

    def read(token: str, raw: bytes) -> Any:
        return client.post(
            "/api/tally-masters", headers=auth(token), files={"file": ("Master.json", raw, "application/json")}
        )

    r = read(staff, b"<ENVELOPE/>")
    assert r.status_code == 422 and r.json()["detail"]["code"] == "xml_export"

    # staff read the file; it suggests the details and changes nothing yet
    r = read(staff, _tally_masters(seller.gstin))
    assert r.status_code == 201, r.text
    sug = r.json()
    assert sug["gstins"] == [seller.gstin] and sug["state_code"] == seller.gstin[:2]
    assert sug["ledger_mapping"]["sales_ledger"] == "Sales Account - Local GST"
    assert sug["counts"]["ledgers"] == 5
    assert client.get("/api/companies", headers=auth(staff)).json() == []

    # the parts of an export can be read together; each file is described
    statutory = codecs.BOM_UTF16_LE + json.dumps(
        {"tallymessage": [{"metadata": {"type": "IncomeTaxClassification", "name": "Allowance"}}]}
    ).encode("utf-16-le")
    r = client.post(
        "/api/tally-masters",
        headers=auth(staff),
        files=[
            ("files", ("AccountingMaster.json", _tally_masters(seller.gstin), "application/json")),
            ("files", ("StatutoryMaster.json", statutory, "application/json")),
        ],
    )
    assert r.status_code == 201, r.text
    assert [s["label"] for s in r.json()["sources"]] == ["Accounting Masters", "Statutory Masters"]
    assert r.json()["counts"]["files"] == 2 and r.json()["counts"]["ledgers"] == 5
    r = client.post(
        "/api/tally-masters",
        headers=auth(staff),
        files=[("files", ("a.json", _tally_masters(seller.gstin), "application/json")), ("files", ("b.xml", b"<X/>"))],
    )
    assert r.status_code == 422 and r.json()["detail"]["message"].startswith("b.xml: ")

    # someone else cannot use this reading
    body = {
        "name": seller.name,
        "gstins": sug["gstins"],
        "ledger_mapping": sug["ledger_mapping"],
        "tally_import_id": sug["import_id"],
    }
    r = client.post("/api/companies", headers=auth(admin), json=body)
    assert r.status_code == 404 and r.json()["detail"]["code"] == "tally_import_not_found"
    r = client.post("/api/companies", headers=auth(staff), json=body)
    assert r.status_code == 201, r.text
    company = r.json()
    assert company["tally_masters"]["counts"]["ledgers"] == 5 and company["tally_masters"]["imported_at"]
    assert company["ledger_mapping"]["output_cgst"] == "CGST"
    # a reading is used once
    assert client.post("/api/companies", headers=auth(staff), json=body).status_code == 404

    # the audit trail records counts, never ledger names
    trail = json.dumps(client.get("/api/audit", headers=auth(admin)).json())
    assert "tally_masters.read" in trail and "Sales Account" not in trail

    # an export lists the masters it needs that the client's Tally does not have
    pdfs = _invoices(synth, tmp_path, 1)
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(staff), json={"name": "May"}).json()
    files = [("files", (p.name, p.read_bytes(), "application/pdf")) for p in pdfs]
    assert client.post(f"/api/batches/{batch['id']}/files", headers=auth(staff), files=files).status_code == 201
    drain(client)
    doc = client.get("/api/documents", headers=auth(staff), params={"batch_id": batch["id"]}).json()["items"][0]
    cur = client.get(f"/api/documents/{doc['id']}", headers=auth(staff)).json()
    assert (
        client.post(
            f"/api/documents/{doc['id']}/approve", headers=auth(staff), json={"version": cur["version"]}
        ).status_code
        == 200
    )
    r = client.post(f"/api/companies/{company['id']}/exports", headers=auth(staff), json={})
    assert r.status_code == 201, r.text
    summary = r.json()["summary"]
    assert r.json()["exported"] == 1, summary
    missing = summary["masters_missing"]
    assert summary["masters_checked_at"] == company["tally_masters"]["imported_at"]
    ledgers = summary["masters"]["Ledger"]
    known = {"Sales Account - Local GST", "Sales Account - Interstate GST", "CGST", "SGST", "IGST"}
    assert set(missing.get("Ledger", [])) == set(ledgers) - known
    assert known & set(ledgers)  # the voucher used the client's own ledger names
    assert "Voucher type" not in missing


def _approve_and_export(client: TestClient, token: str, company_id: str, pdf: Path) -> dict[str, Any]:
    batch = client.post(f"/api/companies/{company_id}/batches", headers=auth(token), json={"name": pdf.stem}).json()
    files = [("files", (pdf.name, pdf.read_bytes(), "application/pdf"))]
    assert client.post(f"/api/batches/{batch['id']}/files", headers=auth(token), files=files).status_code == 201
    drain(client)
    doc = client.get("/api/documents", headers=auth(token), params={"batch_id": batch["id"]}).json()["items"][0]
    cur = client.get(f"/api/documents/{doc['id']}", headers=auth(token)).json()
    r = client.post(f"/api/documents/{doc['id']}/approve", headers=auth(token), json={"version": cur["version"]})
    assert r.status_code == 200, r.text
    r = client.post(f"/api/companies/{company_id}/exports", headers=auth(token), json={})
    assert r.status_code == 201 and r.json()["exported"] == 1, r.text
    summary: dict[str, Any] = r.json()["summary"]
    return summary


def test_ledgers_added_by_hand_after_the_tally_file(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    seller = synth.SELLERS[0]
    supplier = "27AAKFS4821M1ZQ"

    def read(raw: bytes) -> dict[str, Any]:
        r = client.post("/api/tally-masters", headers=auth(admin), files={"file": ("Master.json", raw)})
        assert r.status_code == 201, r.text
        return r.json()

    sug = read(_tally_masters(seller.gstin))
    assert "CGST" in sug["names"]["Ledger"]  # the names come back to check typed names against
    body = {"name": seller.name, "gstins": [seller.gstin], "tally_import_id": sug["import_id"]}

    # names are checked: a GSTIN must be valid, and only a ledger has one
    for bad in (
        {"name": "Sharma Traders", "gstin": "27AAKFS4821M1Z0"},
        {"kind": "Unit", "name": "Box", "gstin": supplier},
    ):
        r = client.post("/api/companies", headers=auth(admin), json={**body, "added_masters": [bad]})
        assert r.status_code == 422 and r.json()["detail"]["code"] == "invalid_master", r.text

    added = [
        {"kind": "Ledger", "name": "Courier Charges", "under": "Indirect Expenses"},
        {"kind": "Ledger", "name": " cgst "},  # already in the file: not kept as added by hand
        {"kind": "Ledger", "name": "Sharma Traders", "under": "Sundry Creditors", "gstin": supplier.lower()},
        {"kind": "Ledger", "name": "courier charges"},  # the same name again
    ]
    r = client.post("/api/companies", headers=auth(admin), json={**body, "added_masters": added})
    assert r.status_code == 201, r.text
    company = r.json()
    assert [(m["name"], m["under"], m["gstin"]) for m in company["added_masters"]] == [
        ("Courier Charges", "Indirect Expenses", None),
        ("Sharma Traders", "Sundry Creditors", supplier),
    ]
    assert all(m["added_at"] and "added_by" not in m for m in company["added_masters"])
    got = client.get(f"/api/companies/{company['id']}/masters", headers=auth(admin)).json()
    assert "CGST" in got["names"]["Ledger"] and len(got["added"]) == 2

    # an export does not ask for a name added by hand; the names it asked for can be noted as created in Tally
    pdfs = _invoices(synth, tmp_path, 2)
    first = _approve_and_export(client, admin, company["id"], pdfs[0])
    missing = first["masters_missing"]
    assert missing.get("Ledger"), first
    assert "Courier Charges" not in missing["Ledger"]
    asked = [{"kind": k, "name": n} for k, names in missing.items() for n in names]
    r = client.post(f"/api/companies/{company['id']}/masters", headers=auth(admin), json={"masters": asked})
    assert r.status_code == 200, r.text
    assert r.json()["added"] == len(asked) and r.json()["skipped"] == 0
    # noting them twice adds nothing, and needs no version
    r = client.post(f"/api/companies/{company['id']}/masters", headers=auth(admin), json={"masters": asked[:1]})
    assert r.json()["added"] == 0 and r.json()["skipped"] == 1
    second = _approve_and_export(client, admin, company["id"], pdfs[1])
    again = {n for names in (second["masters_missing"] or {}).values() for n in names}
    assert not again & {m["name"] for m in asked}

    # the audit trail counts what was added, never the names
    trail = json.dumps(client.get("/api/audit", headers=auth(admin)).json())
    assert "company.masters_added" in trail and "Courier Charges" not in trail and "Sharma Traders" not in trail

    # reading the Tally file again makes it the record: a name it now holds is no longer "added by hand"
    def led(name: str, parent: str) -> dict[str, Any]:
        return {"metadata": {"type": "Ledger", "name": name}, "parent": parent}

    raw = json.loads(_tally_masters(seller.gstin)[2:].decode("utf-16-le"))
    raw["tallymessage"].append(led("Courier Charges", "Indirect Expenses"))
    newer = read(codecs.BOM_UTF16_LE + json.dumps(raw).encode("utf-16-le"))
    cur = client.get(f"/api/companies/{company['id']}", headers=auth(admin)).json()
    r = client.patch(
        f"/api/companies/{company['id']}",
        headers=auth(admin),
        json={"version": cur["version"], "tally_import_id": newer["import_id"]},
    )
    assert r.status_code == 200, r.text
    names = [m["name"] for m in r.json()["added_masters"]]
    assert "Courier Charges" not in names and "Sharma Traders" in names

    # the company form sends the whole list: what it leaves out is removed, and that is audited as a count
    cur = r.json()
    r = client.patch(
        f"/api/companies/{company['id']}", headers=auth(admin), json={"version": cur["version"], "added_masters": []}
    )
    assert r.status_code == 200 and r.json()["added_masters"] == []
    updates = client.get("/api/audit", headers=auth(admin), params={"action": "company.updated"}).json()
    last = next(u for u in updates if u["action"] == "company.updated")
    assert last["details"]["added_masters"] == {"added": 0, "removed": len(names)}


def test_a_line_rate_unlike_tallys_stock_item_needs_review(
    client: TestClient, synth: ModuleType, tmp_path: Path
) -> None:
    admin = setup_admin(client)
    company = _company(client, admin, synth)
    pdf = _invoices(synth, tmp_path, 1)[0]
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "R"}).json()
    files = [("files", (pdf.name, pdf.read_bytes(), "application/pdf"))]
    assert client.post(f"/api/batches/{batch['id']}/files", headers=auth(admin), files=files).status_code == 201
    drain(client)
    doc = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"][0]
    d = client.get(f"/api/documents/{doc['id']}", headers=auth(admin)).json()
    desc = d["extraction"]["items"][0]["description"]["value"]
    t = d["extraction"]["totals"]
    taxed = sum(Decimal(t[k]["value"] or 0) for k in ("cgst", "sgst", "igst"))
    # this layout prints no rate per line: the reviewer enters the invoice's rate on the line
    printed = (taxed * 100 / Decimal(t["taxable_amount"]["value"])).quantize(Decimal(1))
    tally = "28" if printed != 28 else "18"

    # the client's Tally keeps this item, under a stock group that sets a different rate
    gst = [
        {
            "applicablefrom": "20260401",
            "taxability": "Taxable",
            "srcofgstdetails": "Specify Details Here",
            "statewisedetails": [
                {"statename": "\x04 Any", "ratedetails": [{"gstratedutyhead": "IGST", "gstrate": f" {tally}"}]}
            ],
        }
    ]
    msgs = [
        {"metadata": {"type": "Stock Group", "name": "Goods"}, "gstdetails": gst},
        {"metadata": {"type": "Stock Item", "name": desc.upper()}, "parent": "Goods", "baseunits": "Nos"},
    ]
    raw = codecs.BOM_UTF16_LE + json.dumps({"tallymessage": msgs}).encode("utf-16-le")
    r = client.post("/api/tally-masters", headers=auth(admin), files={"file": ("InventoryMaster.json", raw)})
    assert r.status_code == 201 and r.json()["counts"]["stock_item_rates"] == 1
    assert r.json()["sources"][0]["used"] == 2
    cur = client.get(f"/api/companies/{company['id']}", headers=auth(admin)).json()
    r = client.patch(
        f"/api/companies/{company['id']}",
        headers=auth(admin),
        json={"version": cur["version"], "tally_import_id": r.json()["import_id"]},
    )
    assert r.status_code == 200, r.text

    def edit(version: int, changes: dict[str, str]) -> Any:
        r = client.patch(
            f"/api/documents/{doc['id']}", headers=auth(admin), json={"version": version, "changes": changes}
        )
        assert r.status_code == 200, r.text
        return r.json()

    def warnings(d: Any) -> list[Any]:
        return [i for i in d["extraction"]["issues"] if i["code"] == "tally_rate_mismatch"]

    # the next look at the document compares the line with Tally; the line's rate is kept
    d = edit(d["version"], {"items.0.gst_rate": str(printed)})
    found = warnings(d)
    assert [(i["fields"], i["expected"]) for i in found] == [(["items.0.gst_rate"], tally)]
    # the bill mixes rates and its other lines still have none: it cannot be exported yet, and review says so
    assert d["status"] == "blocked"
    assert [i["code"] for i in d["extraction"]["issues"] if i["severity"] == "error"] == ["export_refused"]
    assert Decimal(d["extraction"]["items"][0]["gst_rate"]["user_value"]) == printed
    # evaluating again does not repeat the warning
    d = edit(d["version"], {"items.0.description": desc})
    assert len(warnings(d)) == 1
    # the reviewer decides: with Tally's rate on the line, the warning goes
    d = edit(d["version"], {"items.0.gst_rate": tally})
    assert warnings(d) == []


def test_batch_pause_and_cancel(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    company = _company(client, admin, synth)
    pdf = _invoices(synth, tmp_path, 1)[0]
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "B"}).json()
    client.post(
        f"/api/batches/{batch['id']}/files",
        headers=auth(admin),
        files=[("files", (pdf.name, pdf.read_bytes(), "application/pdf"))],
    )
    assert client.post(f"/api/batches/{batch['id']}/pause", headers=auth(admin)).status_code == 200
    assert drain(client) == 0  # paused batches are not processed
    r = client.post(f"/api/batches/{batch['id']}/cancel", headers=auth(admin))
    assert r.status_code == 200 and r.json()["documents_by_status"] == {"excluded": 1}
    assert drain(client) == 0


def test_audit_tamper_detected(client: TestClient) -> None:
    from local_api.db import AuditLog

    admin = setup_admin(client)
    client.post("/api/companies", headers=auth(admin), json={"name": "Acme"})
    st = client.app_state  # type: ignore[attr-defined]
    with st.sessionmaker() as db:
        row = db.query(AuditLog).order_by(AuditLog.id).first()
        row.details = {"tampered": True}
        db.commit()
    assert client.get("/api/audit/verify", headers=auth(admin)).json()["intact"] is False


def test_migrations_match_models(tmp_path: Path) -> None:
    """The Alembic history must produce exactly the schema the models describe (no forgotten migration)."""
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext
    from local_api.db import Base, make_engine
    from local_api.migrate import current, upgrade

    eng = make_engine(f"sqlite:///{(tmp_path / 'm.db').as_posix()}")
    upgrade(eng)
    assert current(eng) is not None
    with eng.connect() as conn:
        diff = compare_metadata(MigrationContext.configure(conn), Base.metadata)
    eng.dispose()
    assert diff == []


def test_backup_and_restore_roundtrip(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    from local_api.backup import BackupError, restore_backup, verify_backup
    from local_api.migrate import known_revisions

    admin = setup_admin(client)
    company = _company(client, admin, synth)
    pdf = _invoices(synth, tmp_path, 1)[0]
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "B"}).json()
    client.post(
        f"/api/batches/{batch['id']}/files",
        headers=auth(admin),
        files=[("files", (pdf.name, pdf.read_bytes(), "application/pdf"))],
    )
    r = client.post("/api/backups", headers=auth(admin))
    assert r.status_code == 201, r.text
    listed = client.get("/api/backups", headers=auth(admin)).json()["backups"]
    assert [b["name"] for b in listed] == [r.json()["name"]]
    st = client.app_state  # type: ignore[attr-defined]
    archive = st.settings.backups_dir / r.json()["name"]
    manifest = verify_backup(archive)
    assert "database.dump" in manifest["files"] and any(k.startswith("documents/") for k in manifest["files"])
    assert any(k.startswith("keys/") for k in manifest["files"])

    # a damaged archive is refused before anything is touched
    bad = tmp_path / "bad.zip"
    data = bytearray(archive.read_bytes())
    data[len(data) // 3] ^= 0xFF
    bad.write_bytes(bytes(data))
    with pytest.raises(BackupError):
        verify_backup(bad)

    # restore into a fresh location (as after a disk failure)
    from local_api.config import Settings

    target = Settings(data_dir=tmp_path / "restored" / "data", run_worker=False, enforce_license=False)
    aside = restore_backup(archive, target, known_revisions=known_revisions())
    assert not aside.exists()  # nothing was there before
    app2 = create_app(
        Settings(
            data_dir=target.data_dir,
            run_worker=False,
            allowed_hosts=["testserver"],
            license_keyring_path=st.settings.license_keyring_path,
            license_allow_test_keys=True,
        )
    )
    with TestClient(app2) as c2:
        tok = c2.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW}).json()["token"]
        docs = c2.get("/api/documents", headers=auth(tok)).json()["items"]
        assert len(docs) == 1
        assert c2.get(f"/api/documents/{docs[0]['id']}/file", headers=auth(tok)).content == pdf.read_bytes()
        assert c2.get("/api/audit/verify", headers=auth(tok)).json()["intact"] is True


def test_background_worker_processes_uploads(synth: ModuleType, tmp_path: Path) -> None:
    import time

    s = Settings(
        data_dir=tmp_path / "data",
        run_worker=True,
        worker_poll_seconds=0.2,
        auto_backup_hours=0,
        allowed_hosts=["testserver"],
        enforce_license=False,
    )
    with TestClient(create_app(s)) as c:
        admin = setup_admin(c)
        company = _company(c, admin, synth)
        pdf = _invoices(synth, tmp_path, 1)[0]
        batch = c.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "W"}).json()
        c.post(
            f"/api/batches/{batch['id']}/files",
            headers=auth(admin),
            files=[("files", (pdf.name, pdf.read_bytes(), "application/pdf"))],
        )
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            docs = c.get("/api/documents", headers=auth(admin)).json()["items"]
            if docs and docs[0]["status"] not in ("queued", "processing"):
                break
            time.sleep(0.3)
        assert docs[0]["status"] in ("auto_ready", "needs_review"), docs[0]
        assert c.get("/api/dashboard", headers=auth(admin)).json()["queue"]["queued"] == 0


# ------------------------------------------------------------------------------------------ licensing
def test_read_only_without_licence(tmp_path: Path, license_kit: Any) -> None:
    from license_agent.licence import LicenseStore

    s = Settings(
        data_dir=tmp_path / "data",
        run_worker=False,
        allowed_hosts=["testserver"],
        license_keyring_path=str(license_kit.keyring_path),
        license_allow_test_keys=True,
    )
    with TestClient(create_app(s)) as c:
        h = c.get("/api/health").json()
        assert h["license"] == {"state": "unlicensed", "read_only": True}
        admin = setup_admin(c)  # setup and sign-in still work
        r = c.post("/api/companies", headers=auth(admin), json={"name": "Acme"})
        assert r.status_code == 403 and r.json()["detail"]["code"] == "read_only"
        assert c.get("/api/companies", headers=auth(admin)).status_code == 200  # reading still works
        assert c.post("/api/backups", headers=auth(admin)).status_code == 201  # data is never held hostage
        # erasure is never licence-gated (404: no such document, not 403 read_only); editing still is
        r = c.delete("/api/documents/nope", headers=auth(admin), params={"version": 1, "reason": "client asked"})
        assert r.status_code == 404
        r = c.patch("/api/documents/nope", headers=auth(admin), json={"version": 1, "changes": {}})
        assert r.status_code == 403 and r.json()["detail"]["code"] == "read_only"
        # a licence for another installation is refused
        r = c.post("/api/license/import", headers=auth(admin), json={"token": license_kit.issue("inst_" + "0" * 32)})
        assert r.status_code == 422
        # offline activation with a licence file for this installation
        iid = LicenseStore(s.data_dir).installation_id()
        r = c.post("/api/license/import", headers=auth(admin), json={"token": license_kit.issue(iid, seats=1)})
        assert r.status_code == 200 and r.json()["state"] == "active" and r.json()["seats"] == 1
        assert c.post("/api/companies", headers=auth(admin), json={"name": "Acme"}).status_code == 201
        # seats: one seat is taken by the admin, so a second user cannot sign in concurrently
        c.post(
            "/api/users",
            headers=auth(admin),
            json={"username": "ravi", "display_name": "Ravi", "role": "user", "password": "Temp-Pass-991"},
        )
        r = c.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"})
        assert r.status_code == 403 and r.json()["detail"]["code"] == "seats_exhausted"
        c.post("/api/auth/logout", headers=auth(admin))
        assert c.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"}).status_code == 200
        # an expired licence (past grace) makes the app read-only again
        from datetime import UTC, datetime, timedelta

        past = datetime.now(UTC) - timedelta(days=60)
        LicenseStore(s.data_dir).save_token(
            license_kit.issue(
                iid, valid_until=past.isoformat(), grace_days=15, issued_at=(past - timedelta(days=30)).isoformat()
            )
        )
        lic = c.app.state.ip.license.status(fresh=True)  # type: ignore[attr-defined]
        assert lic.state.value == "expired" and lic.read_only


def test_license_seats(client: TestClient) -> None:
    """The licence screen's seat list: who holds a seat now, who is signed in but idle, who is signed out."""
    from datetime import timedelta

    from local_api.db import Session as DbSessionRow
    from sqlalchemy import update

    admin = setup_admin(client)
    for name in ("ravi", "meena"):
        r = client.post(
            "/api/users",
            headers=auth(admin),
            json={"username": name, "display_name": name.title(), "role": "user", "password": "Temp-Pass-991"},
        )
        assert r.status_code == 201, r.text
    ravi = client.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"}).json()["token"]
    assert client.get("/api/license/seats", headers=auth(ravi)).status_code == 403  # Firm Admin only

    out = client.get("/api/license/seats", headers=auth(admin)).json()
    assert out["in_use"] == 2 and out["idle_minutes"] == 30
    by = {p["username"]: p for p in out["people"]}
    assert set(by) == {"admin", "ravi", "meena"}
    assert by["admin"]["seat"] == by["ravi"]["seat"] == "seat" and by["meena"]["seat"] == "out"
    assert by["ravi"]["sign_ins"] == 1 and by["ravi"]["signed_in_at"] and by["ravi"]["last_active_at"]
    assert by["meena"]["signed_in_at"] is None and by["meena"]["sign_ins"] == 0
    assert not {"token", "token_hash", "password_hash"} & set(by["ravi"])

    # Ravi's sign-in has not been used for longer than the idle time: signed in, but no longer holding a seat
    users = {p["username"]: p["id"] for p in out["people"]}
    with client.app_state.sessionmaker() as db:  # type: ignore[attr-defined]
        db.execute(
            update(DbSessionRow)
            .where(DbSessionRow.user_id == users["ravi"])
            .values(last_seen_at=datetime.now(UTC) - timedelta(minutes=45))
        )
        db.commit()
    out = client.get("/api/license/seats", headers=auth(admin)).json()
    by = {p["username"]: p for p in out["people"]}
    assert out["in_use"] == 1 and by["ravi"]["seat"] == "idle"

    client.post("/api/auth/logout", headers=auth(ravi))
    by = {p["username"]: p for p in client.get("/api/license/seats", headers=auth(admin)).json()["people"]}
    assert by["ravi"]["seat"] == "out" and by["ravi"]["last_active_at"]  # falls back to the last sign-in


# ------------------------------------------------------------------------------------------ learning
def test_learning_from_corrections(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    company = _company(client, admin, synth)
    seller = synth.SELLERS[0]
    specs = [
        s
        for s in synth.build_corpus(40, 4242)
        if s.seller is seller and s.title == "TAX INVOICE" and not s.extra_pages_of_items
    ]
    buyer = specs[0].buyer
    same_buyer = [s for s in specs if s.buyer is buyer][:3]
    assert len(same_buyer) == 3, "corpus needs three invoices from one seller to one buyer"
    paths = []
    for s in same_buyer:
        p = tmp_path / f"{s.slug}.pdf"
        synth.render(s, p)
        paths.append(p)

    def upload(p: Path) -> dict[str, Any]:
        b = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": p.stem}).json()
        client.post(
            f"/api/batches/{b['id']}/files",
            headers=auth(admin),
            files=[("files", (p.name, p.read_bytes(), "application/pdf"))],
        )
        drain(client)
        doc = client.get("/api/documents", headers=auth(admin), params={"batch_id": b["id"]}).json()["items"][0]
        return client.get(f"/api/documents/{doc['id']}", headers=auth(admin)).json()

    first = upload(paths[0])
    original = first["extraction"]["buyer"]["legal_name"]["value"]
    corrected = f"{original} (Camp Branch)"
    r = client.patch(
        f"/api/documents/{first['id']}",
        headers=auth(admin),
        json={"version": first["version"], "changes": {"buyer.legal_name": corrected}},
    )
    assert r.status_code == 200, r.text
    r = client.post(f"/api/documents/{first['id']}/approve", headers=auth(admin), json={"version": r.json()["version"]})
    assert r.status_code == 200, r.text
    rules = client.get(f"/api/companies/{company['id']}/rules", headers=auth(admin)).json()
    assert [(x["field"], x["original"], x["value"]) for x in rules] == [("buyer.legal_name", original, corrected)]

    second = upload(paths[1])
    f = second["extraction"]["buyer"]["legal_name"]
    assert f["value"] == corrected and f["evidence"]["method"] == "learned"
    assert f["evidence"]["raw_text"] == original  # the document's own reading is kept as evidence

    client.post(f"/api/rules/{rules[0]['id']}/deactivate", headers=auth(admin))
    third = upload(paths[2])
    assert third["extraction"]["buyer"]["legal_name"]["value"] == original
    actions = {a["action"] for a in client.get("/api/audit", headers=auth(admin)).json()}
    assert {"learning.rule_learned", "learning.rule_deactivated"} <= actions


# ------------------------------------------------------------------------------------------ deletion and retention
def test_delete_document_and_retention(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    from datetime import timedelta

    from local_api.db import Document, utcnow
    from local_api.retention import apply_retention

    admin = setup_admin(client)
    company = _company(client, admin, synth)
    pdfs = _invoices(synth, tmp_path, 2)
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "Del"}).json()
    files = [("files", (p.name, p.read_bytes(), "application/pdf")) for p in pdfs]
    files.append(("files", ("copy.pdf", pdfs[0].read_bytes(), "application/pdf")))  # shares the stored file
    client.post(f"/api/batches/{batch['id']}/files", headers=auth(admin), files=files)
    drain(client)
    docs = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"]
    by_name = {d["original_name"]: d for d in docs}
    first, copy, other = by_name[pdfs[0].name], by_name["copy.pdf"], by_name[pdfs[1].name]
    st = client.app_state  # type: ignore[attr-defined]
    with st.sessionmaker() as db:
        stored = {d.id: Path(d.stored_path) for d in db.query(Document)}
    assert client.get(f"/api/documents/{first['id']}/pages/0", headers=auth(admin)).status_code == 200

    # a standard user cannot delete; a stale version is refused; a reason is required
    client.post(
        "/api/users",
        headers=auth(admin),
        json={"username": "meera", "display_name": "Meera", "role": "reviewer", "password": "Temp-Pass-991"},
    )
    rv = client.post("/api/auth/login", json={"username": "meera", "password": "Temp-Pass-991"}).json()["token"]
    client.post(
        "/api/auth/change-password",
        headers=auth(rv),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    url = f"/api/documents/{first['id']}"
    r = client.delete(url, headers=auth(rv), params={"version": first["version"], "reason": "client asked"})
    assert r.status_code == 403 and r.json()["detail"]["code"] == "forbidden", r.text
    r = client.delete(url, headers=auth(admin), params={"version": first["version"] - 1, "reason": "client asked"})
    assert r.status_code == 409
    assert client.delete(url, headers=auth(admin), params={"version": first["version"]}).status_code == 422

    # the stored file is shared with the copy, so it stays; the record goes
    r = client.delete(url, headers=auth(admin), params={"version": first["version"], "reason": "client asked"})
    assert r.status_code == 200, r.text
    assert r.json()["file"] == 0
    assert stored[first["id"]].exists()
    assert client.get(url, headers=auth(admin)).status_code == 404
    # deleting the last user of the file removes it, and its cached pages
    r = client.delete(
        f"/api/documents/{copy['id']}", headers=auth(admin), params={"version": copy["version"], "reason": "dup"}
    )
    assert r.status_code == 200 and r.json()["file"] == 1 and r.json()["cached_pages"] >= 1
    assert not stored[copy["id"]].exists()

    events = [a for a in client.get("/api/audit", headers=auth(admin)).json() if a["action"] == "document.deleted"]
    assert len(events) == 2 and events[0]["details"]["reason"] in {"client asked", "dup"}
    assert pdfs[0].name not in json.dumps(events)  # the audit keeps no document contents or names
    assert client.get("/api/audit/verify", headers=auth(admin)).json()["intact"] is True

    # retention: only finished documents older than the cut-off are deleted
    r = client.post(
        f"/api/documents/{other['id']}/reject",
        headers=auth(admin),
        json={"version": client.get(f"/api/documents/{other['id']}", headers=auth(admin)).json()["version"]},
    )
    assert r.status_code == 200, r.text
    with st.sessionmaker() as db:
        assert apply_retention(db, st.settings, 30) == {"documents": 0, "exports": 0}
        d = db.get(Document, other["id"])
        assert d is not None
        d.updated_at = utcnow() - timedelta(days=31)
        db.commit()
        assert apply_retention(db, st.settings, 30) == {"documents": 1, "exports": 0}
    assert not stored[other["id"]].exists()
    assert client.get("/api/privacy", headers=auth(admin)).json()["retention"]["days"] == 0


def test_review_lock_names_the_holder(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    company = _company(client, admin, synth)
    pdf = _invoices(synth, tmp_path, 1)[0]
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "L"}).json()
    client.post(
        f"/api/batches/{batch['id']}/files",
        headers=auth(admin),
        files=[("files", (pdf.name, pdf.read_bytes(), "application/pdf"))],
    )
    drain(client)
    doc = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"][0]
    client.post(
        "/api/users",
        headers=auth(admin),
        json={
            "username": "asha",
            "display_name": "Asha K",
            "role": "user",
            "password": "Temp-Pass-991",
            "company_ids": [company["id"]],
        },
    )
    tok = client.post("/api/auth/login", json={"username": "asha", "password": "Temp-Pass-991"}).json()["token"]
    client.post(
        "/api/auth/change-password",
        headers=auth(tok),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    assert client.post(f"/api/documents/{doc['id']}/lock", headers=auth(admin)).status_code == 200
    r = client.post(f"/api/documents/{doc['id']}/lock", headers=auth(tok))
    assert r.status_code == 423
    detail = r.json()["detail"]
    assert detail["code"] == "locked" and detail["locked_by_name"] == "Firm Admin"
    assert "Firm Admin is reviewing" in detail["message"]
    r = client.patch(
        f"/api/documents/{doc['id']}",
        headers=auth(tok),
        json={"version": doc["version"], "changes": {"document.po_number": "PO-9"}},
    )
    assert r.status_code == 423  # edits are refused while someone else holds the lock
    client.delete(f"/api/documents/{doc['id']}/lock", headers=auth(admin))
    assert client.post(f"/api/documents/{doc['id']}/lock", headers=auth(tok)).status_code == 200


def _staff(client: TestClient, admin: str, username: str, company_ids: list[str]) -> tuple[str, str]:
    """A User-role account listed for ``company_ids``: (user id, session token)."""
    r = client.post(
        "/api/users",
        headers=auth(admin),
        json={
            "username": username,
            "display_name": username.title(),
            "role": "user",
            "password": "Temp-Pass-991",
            "company_ids": company_ids,
        },
    )
    assert r.status_code == 201, r.text
    assert r.json()["company_ids"] == company_ids
    tok = client.post("/api/auth/login", json={"username": username, "password": "Temp-Pass-991"}).json()["token"]
    r = client.post(
        "/api/auth/change-password",
        headers=auth(tok),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    assert r.status_code == 204, r.text
    return str(client.get("/api/auth/me", headers=auth(tok)).json()["id"]), str(tok)


def test_people_see_only_their_companies(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    a = _company(client, admin, synth)
    other = synth.SELLERS[1]
    b = client.post("/api/companies", headers=auth(admin), json={"name": other.name, "gstins": [other.gstin]}).json()
    assert a["people"] == [] and b["people"] == []  # a Firm Admin sees who works on a company; nobody yet
    pdf = _invoices(synth, tmp_path, 1)[0]
    batch = client.post(f"/api/companies/{a['id']}/batches", headers=auth(admin), json={"name": "A"}).json()
    client.post(
        f"/api/batches/{batch['id']}/files",
        headers=auth(admin),
        files=[("files", (pdf.name, pdf.read_bytes(), "application/pdf"))],
    )
    drain(client)
    doc = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"][0]
    asha_id, asha = _staff(client, admin, "asha", [a["id"]])
    ravi_id, ravi = _staff(client, admin, "ravi", [b["id"]])

    def ids(tok: str) -> list[str]:
        return [c["id"] for c in client.get("/api/companies", headers=auth(tok)).json()]

    assert ids(asha) == [a["id"]] and ids(ravi) == [b["id"]]
    assert sorted(ids(admin)) == sorted([a["id"], b["id"]])
    assert client.get("/api/companies", headers=auth(asha)).json()[0]["people"] is None  # only admins see who
    assert client.get(f"/api/documents/{doc['id']}", headers=auth(asha)).status_code == 200

    # everything of company A answers to Ravi as if it did not exist
    for path in (
        f"/api/companies/{a['id']}",
        f"/api/companies/{a['id']}/batches",
        f"/api/companies/{a['id']}/exports",
        f"/api/companies/{a['id']}/rules",
        f"/api/batches/{batch['id']}",
        f"/api/documents/{doc['id']}",
        f"/api/documents/{doc['id']}/file",
        f"/api/documents/{doc['id']}/pages/0",
    ):
        assert client.get(path, headers=auth(ravi)).status_code == 404, path
    for path, body in (
        (f"/api/documents/{doc['id']}/lock", None),
        (f"/api/documents/{doc['id']}/approve", {"version": doc["version"]}),
        (f"/api/companies/{a['id']}/batches", {"name": "x"}),
        (f"/api/companies/{a['id']}/exports", {}),
        (f"/api/batches/{batch['id']}/pause", None),
    ):
        assert client.post(path, headers=auth(ravi), json=body).status_code == 404, path
    r = client.patch(f"/api/companies/{a['id']}", headers=auth(ravi), json={"version": a["version"], "name": "Hijack"})
    assert r.status_code == 404
    r = client.patch(f"/api/documents/{doc['id']}", headers=auth(ravi), json={"version": doc["version"], "changes": {}})
    assert r.status_code == 404
    assert client.get("/api/documents", headers=auth(ravi)).json()["total"] == 0
    assert client.get("/api/documents", headers=auth(ravi), params={"company_id": a["id"]}).json()["total"] == 0
    r = client.get("/api/documents", headers=auth(ravi), params={"q": doc["original_name"][:6]})
    assert r.json()["total"] == 0  # search does not reach other companies either
    claim = client.post("/api/documents/claim-next", headers=auth(ravi), json={"candidates": [doc["id"]]}).json()
    assert claim == {"document_id": None, "skipped": []}
    dash = client.get("/api/dashboard", headers=auth(ravi)).json()
    assert dash["documents_by_status"] == {} and dash["recent_batches"] == []
    assert dash["onboarding"]["companies"] == 1 and dash["onboarding"]["documents"] == 0

    # whoever adds a company works on it; only a Firm Admin chooses who else does
    mine = client.post("/api/companies", headers=auth(ravi), json={"name": "Ravi Traders"}).json()
    assert mine["id"] in ids(ravi) and mine["id"] not in ids(asha)
    r = client.post("/api/companies", headers=auth(ravi), json={"name": "Z", "people": [asha_id]})
    assert r.status_code == 403
    r = client.patch(f"/api/companies/{mine['id']}", headers=auth(ravi), json={"version": 1, "people": [asha_id]})
    assert r.status_code == 403
    assert client.get(f"/api/companies/{mine['id']}", headers=auth(admin)).json()["people"] == [ravi_id]

    # a Firm Admin puts Ravi on company A too: users 3 and 4 work on the same company
    r = client.patch(
        f"/api/companies/{a['id']}", headers=auth(admin), json={"version": a["version"], "people": [asha_id, ravi_id]}
    )
    assert r.status_code == 200 and sorted(r.json()["people"]) == sorted([asha_id, ravi_id])
    assert r.json()["version"] == a["version"]  # who works on it is not part of the company's details
    assert client.get(f"/api/documents/{doc['id']}", headers=auth(ravi)).status_code == 200
    users = {u["username"]: u for u in client.get("/api/users", headers=auth(admin)).json()}
    assert users["admin"]["company_ids"] is None  # a Firm Admin sees every company
    assert sorted(users["ravi"]["company_ids"]) == sorted([a["id"], b["id"], mine["id"]])
    r = client.patch(f"/api/users/{ravi_id}", headers=auth(admin), json={"company_ids": ["no-such-company"]})
    assert r.status_code == 422

    # taken off company A, Asha's open invoice is free for Ravi at once and she no longer sees it
    assert client.post(f"/api/documents/{doc['id']}/lock", headers=auth(asha)).status_code == 200
    assert client.post(f"/api/documents/{doc['id']}/lock", headers=auth(ravi)).status_code == 423
    r = client.patch(f"/api/users/{asha_id}", headers=auth(admin), json={"company_ids": []})
    assert r.status_code == 200 and r.json()["company_ids"] == []
    assert client.post(f"/api/documents/{doc['id']}/lock", headers=auth(ravi)).status_code == 200
    assert client.get(f"/api/documents/{doc['id']}", headers=auth(asha)).status_code == 404
    assert ids(asha) == []
    log = client.get("/api/audit", headers=auth(admin), params={"limit": 200}).json()
    actions = [e["action"] for e in log]
    assert "company.people_changed" in actions and "user.companies_changed" in actions


def test_next_skips_invoices_a_colleague_has_open(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    company = _company(client, admin, synth)
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "N"}).json()
    client.post(
        f"/api/batches/{batch['id']}/files",
        headers=auth(admin),
        files=[("files", (p.name, p.read_bytes(), "application/pdf")) for p in _invoices(synth, tmp_path, 3)],
    )
    drain(client)
    docs = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"]
    queue = [d["id"] for d in docs if d["status"] in ("needs_review", "auto_ready", "blocked")]
    assert len(queue) >= 2, [d["status"] for d in docs]
    _, asha = _staff(client, admin, "asha", [company["id"]])
    _, ravi = _staff(client, admin, "ravi", [company["id"]])

    def claim(tok: str, ids: list[str]) -> dict[str, Any]:
        r = client.post("/api/documents/claim-next", headers=auth(tok), json={"candidates": ids})
        assert r.status_code == 200, r.text
        return dict(r.json())

    assert claim(asha, queue) == {"document_id": queue[0], "skipped": []}
    # Ravi presses Next on the same queue: he gets the next free invoice, and is told who has the first
    assert claim(ravi, queue) == {"document_id": queue[1], "skipped": [{"id": queue[0], "locked_by_name": "Asha"}]}
    assert claim(asha, queue)["document_id"] == queue[0]  # her own lock does not stop her
    listed = {d["id"]: d for d in client.get("/api/documents", headers=auth(ravi)).json()["items"]}
    assert listed[queue[0]]["locked_by_name"] == "Asha" and listed[queue[1]]["locked_by_name"] == "Ravi"
    detail = client.get(f"/api/documents/{queue[0]}", headers=auth(ravi)).json()
    assert detail["locked_by_name"] == "Asha"
    client.delete(f"/api/documents/{queue[0]}/lock", headers=auth(asha))
    assert claim(ravi, [queue[0]])["document_id"] == queue[0]
    assert claim(asha, ["unknown-document"]) == {"document_id": None, "skipped": []}


def test_add_remove_restore_lines(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    company = _company(client, admin, synth)
    pdf = _invoices(synth, tmp_path, 1)[0]
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "Lines"}).json()
    client.post(
        f"/api/batches/{batch['id']}/files",
        headers=auth(admin),
        files=[("files", (pdf.name, pdf.read_bytes(), "application/pdf"))],
    )
    drain(client)
    doc = client.get("/api/documents", headers=auth(admin), params={"batch_id": batch["id"]}).json()["items"][0]
    d = client.get(f"/api/documents/{doc['id']}", headers=auth(admin)).json()
    items = d["extraction"]["items"]
    n = len(items)
    assert n >= 1
    first = items[0]

    def edit(version: int, **body: Any) -> Any:
        return client.patch(f"/api/documents/{doc['id']}", headers=auth(admin), json={"version": version, **body})

    # remove: the line stays, with its reading and evidence, but no longer counts
    r = edit(d["version"], remove_lines=[0])
    assert r.status_code == 200, r.text
    d = r.json()
    line = d["extraction"]["items"][0]
    assert line["removed"] is True
    assert line["description"]["value"] == first["description"]["value"]
    assert line["taxable_value"]["evidence"] == first["taxable_value"]["evidence"]
    # a removed line cannot be changed until it is restored
    r = edit(d["version"], changes={"items.0.description": "x"})
    assert r.status_code == 422 and "restore" in r.json()["detail"]["message"]
    # nonsense is refused
    assert edit(d["version"], remove_lines=[n + 5]).status_code == 422
    assert edit(d["version"], remove_lines=[0], restore_lines=[0]).status_code == 422
    assert edit(d["version"], add_lines=51).status_code == 422

    # restore it, and add a line filled in by the reviewer in the same request
    r = edit(
        d["version"],
        restore_lines=[0],
        add_lines=1,
        changes={f"items.{n}.description": "Loading charges", f"items.{n}.quantity": "1", f"items.{n}.rate": "250"},
    )
    assert r.status_code == 200, r.text
    d = r.json()
    items = d["extraction"]["items"]
    assert items[0]["removed"] is False and len(items) == n + 1
    added = items[n]
    assert added["added_by_user"] is True and added["index"] == max(i["index"] for i in items[:n]) + 1
    assert added["description"]["user_value"] == "Loading charges" and added["description"]["value"] is None
    assert added["description"]["evidence"] is None and added["description"]["status"] == "corrected"
    # the engine still derives what it can from the reviewer's values (and says so)
    assert added["taxable_value"]["value"] == "250.00"
    assert added["taxable_value"]["evidence"]["method"] == "derived"

    events = [a for a in client.get("/api/audit", headers=auth(admin)).json() if a["action"] == "document.edited"]
    details = [e["details"] for e in events]
    assert any(x.get("lines_removed") == [first["index"]] for x in details)
    assert any(x.get("lines_restored") == [first["index"]] and x.get("lines_added") == 1 for x in details)


def test_queue_search_sort_counts_and_onboarding(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    admin = setup_admin(client)
    ob = client.get("/api/dashboard", headers=auth(admin)).json()["onboarding"]
    assert ob["companies"] == 0 and ob["documents"] == 0 and ob["my_totp_enabled"] is False
    assert ob["last_backup_at"] is None
    company = _company(client, admin, synth)
    pdfs = _invoices(synth, tmp_path, 3)
    batch = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": "S"}).json()
    client.post(
        f"/api/batches/{batch['id']}/files",
        headers=auth(admin),
        files=[("files", (p.name, p.read_bytes(), "application/pdf")) for p in pdfs],
    )
    drain(client)
    docs = client.get("/api/documents", headers=auth(admin), params={"company_id": company["id"]}).json()
    assert docs["total"] == 3 and sum(docs["counts"].values()) == 3
    target = client.get(f"/api/documents/{docs['items'][1]['id']}", headers=auth(admin)).json()
    number = target["extraction"]["document"]["invoice_number"]["value"]
    buyer = target["extraction"]["buyer"]["legal_name"]["value"]

    def search(q: str, **extra: Any) -> dict[str, Any]:
        params = {"company_id": company["id"], "q": q, **extra}
        return client.get("/api/documents", headers=auth(admin), params=params).json()

    found = search(number)
    assert target["id"] in {d["id"] for d in found["items"]}
    assert search(pdfs[2].name)["items"][0]["original_name"] == pdfs[2].name
    assert search(buyer[:6])["total"] >= 1  # names come from the extracted data
    assert search("no-such-invoice-xyz")["total"] == 0
    assert search("no-such-invoice-xyz")["counts"] == {}
    by_total = client.get(
        "/api/documents", headers=auth(admin), params={"company_id": company["id"], "sort": "total", "order": "desc"}
    ).json()["items"]
    totals = [float(d["grand_total"]) for d in by_total]
    assert totals == sorted(totals, reverse=True)
    assert client.get("/api/documents", headers=auth(admin), params={"sort": "drop table"}).status_code == 422
    client.post("/api/backups", headers=auth(admin))
    ob = client.get("/api/dashboard", headers=auth(admin)).json()["onboarding"]
    assert ob["companies"] == 1 and ob["documents"] == 3 and ob["users"] == 1 and ob["last_backup_at"]


def test_migrations_keep_existing_users(tmp_path: Path) -> None:
    """Upgrading a database that already has users and their sessions (rows that refer to "users")."""
    from local_api.db import make_engine
    from local_api.migrate import current, upgrade
    from sqlalchemy import text

    eng = make_engine(f"sqlite:///{(tmp_path / 'm.db').as_posix()}")
    upgrade(eng, "0005")
    with eng.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id, username, display_name, role, password_hash, must_change_password, active,"
                " failed_attempts, totp_enabled, recovery_codes, created_at)"
                " VALUES ('u1', 'priya', 'Priya', 'user', 'x', 0, 1, 0, 0, '[]', '2026-12-01 10:00:00')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO sessions (id, token_hash, user_id, kind, created_at, last_seen_at, expires_at, revoked)"
                " VALUES ('s1', 'h', 'u1', 'session', '2026-12-01 10:00:00', '2026-12-01 10:00:00',"
                " '2026-12-02 10:00:00', 0)"
            )
        )
        conn.execute(
            text(
                "INSERT INTO users (id, username, display_name, role, password_hash, must_change_password, active,"
                " failed_attempts, totp_enabled, recovery_codes, created_at)"
                " VALUES ('u0', 'admin', 'Admin', 'firm_admin', 'x', 0, 1, 0, 0, '[]', '2026-12-01 10:00:00')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO companies (id, name, aliases, gstins, pans, ledger_mapping, settings, archived,"
                " created_at, version) VALUES ('c1', 'ABC Traders', '[]', '[]', '[]', '{}', '{}', 0,"
                " '2026-12-01 10:00:00', 1)"
            )
        )
    upgrade(eng)
    with eng.connect() as conn:
        assert conn.execute(text("SELECT username, totp_required FROM users ORDER BY id")).all() == [
            ("admin", 0),
            ("priya", 0),
        ]
        assert conn.execute(text("SELECT count(*) FROM sessions")).scalar() == 1
        # people keep seeing the companies they saw before; a Firm Admin sees every company without a row
        assert conn.execute(text("SELECT company_id, user_id FROM company_members")).all() == [("c1", "u1")]
        # a company from before has nothing added by hand
        assert conn.execute(text("SELECT added_masters FROM companies")).all() == [(None,)]
    assert current(eng) == "0010"
    eng.dispose()


def test_rename_and_delete_batches_and_companies(client: TestClient, synth: ModuleType, tmp_path: Path) -> None:
    from local_api.db import Document, Export

    admin = setup_admin(client)
    company = _company(client, admin, synth)
    _, staff = _staff(client, admin, "ravi", [company["id"]])
    pdfs = _invoices(synth, tmp_path, 3)

    def batch_with(name: str, paths: list[Path]) -> dict[str, Any]:
        b = client.post(f"/api/companies/{company['id']}/batches", headers=auth(admin), json={"name": name}).json()
        files = [("files", (p.name, p.read_bytes(), "application/pdf")) for p in paths]
        assert client.post(f"/api/batches/{b['id']}/files", headers=auth(admin), files=files).status_code == 201
        return dict(b)

    first = batch_with("Nov", pdfs[:2])
    second = batch_with("Dec", pdfs[2:])
    drain(client)
    st = client.app_state  # type: ignore[attr-defined]
    with st.sessionmaker() as db:
        stored = [Path(d.stored_path) for d in db.query(Document).filter(Document.batch_id == first["id"])]
    assert len(stored) == 2 and all(p.exists() for p in stored)

    # anyone who uploads may rename a batch; the new name is trimmed, an empty one refused, and it is audited
    r = client.patch(f"/api/batches/{first['id']}", headers=auth(staff), json={"name": "  November purchases "})
    assert r.status_code == 200 and r.json()["name"] == "November purchases", r.text
    assert client.patch(f"/api/batches/{first['id']}", headers=auth(staff), json={"name": "   "}).status_code == 422
    assert (
        client.patch(f"/api/batches/{first['id']}", headers=auth(staff), json={"name": "x", "extra": 1}).status_code
        == 422
    )

    # only a Firm Admin deletes, with a reason; the batch, its invoices and their files go
    url = f"/api/batches/{first['id']}"
    assert client.delete(url, headers=auth(staff), params={"reason": "wrong client"}).status_code == 403
    assert client.delete(url, headers=auth(admin)).status_code == 422
    r = client.delete(url, headers=auth(admin), params={"reason": "wrong client"})
    assert r.status_code == 200, r.text
    assert r.json()["documents"] == 2 and r.json()["files"] == 2
    assert not any(p.exists() for p in stored)
    assert client.get(url, headers=auth(admin)).status_code == 404
    left = client.get("/api/documents", headers=auth(admin), params={"company_id": company["id"]}).json()
    assert left["total"] == 1
    actions = [a["action"] for a in client.get("/api/audit", headers=auth(admin)).json()]
    assert "batch.renamed" in actions and "batch.deleted" in actions and actions.count("document.deleted") == 2

    # a batch with an invoice still being read is refused, and nothing is removed
    with st.sessionmaker() as db:
        d = db.query(Document).filter(Document.batch_id == second["id"]).one()
        d.status = "processing"
        db.commit()
    r = client.delete(f"/api/batches/{second['id']}", headers=auth(admin), params={"reason": "tidy"})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "invalid_state"
    with st.sessionmaker() as db:
        d = db.query(Document).filter(Document.batch_id == second["id"]).one()
        d.status = "needs_review"
        db.commit()

    # approve and export the last invoice, so the company has an export package to delete too
    doc = client.get("/api/documents", headers=auth(admin), params={"batch_id": second["id"]}).json()["items"][0]
    cur = client.get(f"/api/documents/{doc['id']}", headers=auth(admin)).json()
    assert (
        client.post(
            f"/api/documents/{doc['id']}/approve", headers=auth(admin), json={"version": cur["version"]}
        ).status_code
        == 200
    )
    assert client.post(f"/api/companies/{company['id']}/exports", headers=auth(admin), json={}).status_code == 201
    with st.sessionmaker() as db:
        export_file = Path(db.query(Export).one().path)
    assert export_file.exists()

    curl = f"/api/companies/{company['id']}"
    c = client.get(curl, headers=auth(admin)).json()
    ok = {"version": c["version"], "reason": "client left the firm", "confirm_name": c["name"].upper() + " "}
    assert client.delete(curl, headers=auth(staff), params=ok).status_code == 403
    r = client.delete(curl, headers=auth(admin), params={**ok, "confirm_name": "Someone else"})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "name_mismatch"
    assert client.delete(curl, headers=auth(admin), params={**ok, "version": c["version"] - 1}).status_code == 409
    r = client.delete(curl, headers=auth(admin), params=ok)  # the name matches ignoring case and spaces
    assert r.status_code == 200, r.text
    assert r.json()["documents"] == 1 and r.json()["exports"] == 1 and r.json()["batches"] == 1
    assert not export_file.exists()
    assert client.get(curl, headers=auth(admin)).status_code == 404
    assert client.get("/api/companies", headers=auth(admin), params={"include_archived": True}).json() == []
    assert client.get("/api/users", headers=auth(admin)).json()[1]["company_ids"] == []
    events = [a for a in client.get("/api/audit", headers=auth(admin)).json() if a["action"] == "company.deleted"]
    assert len(events) == 1 and events[0]["details"]["reason"] == "client left the firm"
    assert client.get("/api/audit/verify", headers=auth(admin)).json()["intact"] is True


# ------------------------------------------------------------------------------------------ many users at once
def _sheet(rows: list[list[Any]]) -> bytes:
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Users"
    for r in rows:
        ws.append(r)
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def test_users_from_a_spreadsheet(client: TestClient) -> None:
    from local_api.db import AuditLog
    from local_api.user_import import COLUMNS

    admin = setup_admin(client)
    ids = {}
    for name in ("Shree Ganesh Trading Co.", "Maharashtra Demo Traders", "Old Client"):
        r = client.post("/api/companies", headers=auth(admin), json={"name": name})
        assert r.status_code == 201, r.text
        ids[name] = r.json()["id"]
    old = client.get(f"/api/companies/{ids['Old Client']}", headers=auth(admin)).json()
    r = client.patch(
        f"/api/companies/{ids['Old Client']}", headers=auth(admin), json={"archived": True, "version": old["version"]}
    )
    assert r.status_code == 200, r.text
    _, staff = _staff(client, admin, "ravi", [ids["Shree Ganesh Trading Co."]])

    # the template: Excel lists the current companies (not archived ones) and explains every column; CSV is the header
    r = client.get("/api/users/import-template", headers=auth(admin))
    assert r.status_code == 200 and "Users_template.xlsx" in r.headers["content-disposition"]
    wb = load_workbook(io.BytesIO(r.content))
    assert wb.sheetnames == ["Users", "Companies", "Read me"]
    assert tuple(c.value for c in wb["Users"][1]) == COLUMNS
    assert [c.value for c in wb["Companies"]["A"]][1:] == ["Maharashtra Demo Traders", "Shree Ganesh Trading Co."]
    r = client.get("/api/users/import-template", headers=auth(admin), params={"format": "csv"})
    assert r.status_code == 200 and r.content.decode("utf-8-sig").strip() == ",".join(COLUMNS)
    assert client.get("/api/users/import-template", headers=auth(admin), params={"format": "pdf"}).status_code == 422

    # only a Firm Admin may do any of it
    assert client.get("/api/users/import-template", headers=auth(staff)).status_code == 403
    sheet = _sheet([list(COLUMNS), ["a.b", "A B", "", "", "", ""]])
    files = {"file": ("users.xlsx", sheet, "application/octet-stream")}
    assert client.post("/api/users/import", headers=auth(staff), files=files).status_code == 403
    one = {"username": "x.y", "display_name": "X Y", "role": "user"}
    assert client.post("/api/users/bulk", headers=auth(staff), json={"users": [one]}).status_code == 403

    # reading checks every row and changes nothing
    sheet = _sheet(
        [
            [None],
            list(COLUMNS),
            ["Ravi.K", "  Ravi   Kumar ", "User", "shree ganesh trading co;  Maharashtra Demo Traders", None, "Yes"],
            ["neha", "Neha Shah", "Firm Admin", "Nobody Ltd", None, None],
            [None, None, None, None, None, None],
            ["x", "", "Boss", "Unknown Co; Old Client; Maharashtra Demo Trader", "short", "maybe"],
            ["ravi.k", "Ravi Again", "user", "", "Better-Pass-2026", "no"],
            ["admin", "Someone", "", "All", "", ""],
        ]
    )
    r = client.post("/api/users/import", headers=auth(admin), files={"file": ("users.xlsx", sheet, "x")})
    assert r.status_code == 200, r.text
    people = r.json()["people"]
    assert [p["row"] for p in people] == [3, 4, 6, 7, 8]
    ravi, neha, bad, dup, taken = people
    assert ravi["username"] == "ravi.k" and ravi["display_name"] == "Ravi Kumar" and ravi["totp_required"] is True
    assert ravi["company_ids"] == [ids["Shree Ganesh Trading Co."], ids["Maharashtra Demo Traders"]]
    assert ravi["problems"] == [] and ravi["password"] is None
    assert neha["role"] == "firm_admin" and neha["company_ids"] == [] and neha["problems"] == []
    text = " ".join(bad["problems"])
    for part in ("Role", "two-step", "Unknown Co", "archived", "Username must", "Full name is empty", "password"):
        assert part in text, (part, text)
    assert "Did you mean “Maharashtra Demo Traders”?" in text, text
    assert any("also on row 3" in p for p in dup["problems"]), dup
    assert any("already in use" in p for p in taken["problems"]), taken
    assert sorted(taken["company_ids"]) == sorted([ids["Shree Ganesh Trading Co."], ids["Maharashtra Demo Traders"]])
    assert len(client.get("/api/users", headers=auth(admin)).json()) == 2

    # files that cannot be read say why
    for raw, code in (
        (b"\xd0\xcf\x11\xe0rest", "old_excel"),
        (b"Name;Email\nA;b\n", "no_header"),
        (b"", "empty"),
        (b"Username,Full name\n", "empty"),
        (("Username,Full name\n" + "".join(f"u{i:03d},U {i}\n" for i in range(201))).encode(), "too_many"),
        (b"PK\x03\x04broken", "unreadable"),
    ):
        r = client.post("/api/users/import", headers=auth(admin), files={"file": ("f", raw, "x")})
        assert r.status_code == 422 and r.json()["detail"]["code"] == code, (code, r.text)

    # people typed into the downloaded template (500 formatted rows), with gaps, keep the row numbers Excel shows
    tpl = load_workbook(io.BytesIO(client.get("/api/users/import-template", headers=auth(admin)).content))
    tpl["Users"]["A2"], tpl["Users"]["B2"] = "first.one", "First One"
    tpl["Users"]["A400"], tpl["Users"]["B400"] = "far.down", "Far Down"
    out = io.BytesIO()
    tpl.save(out)
    r = client.post("/api/users/import", headers=auth(admin), files={"file": ("t.xlsx", out.getvalue(), "x")})
    assert r.status_code == 200, r.text
    assert [(p["row"], p["username"], p["problems"]) for p in r.json()["people"]] == [
        (2, "first.one", []),
        (400, "far.down", []),
    ]

    # CSV, with semicolons as Excel writes them in some regions
    csv_raw = "\ufeffUsername;Full name;Role;Companies\nmeera;Meera Iyer;User;All\n".encode()
    r = client.post("/api/users/import", headers=auth(admin), files={"file": ("u.csv", csv_raw, "text/csv")})
    assert r.status_code == 200, r.text
    (meera,) = r.json()["people"]
    assert meera["problems"] == [] and len(meera["company_ids"]) == 2  # every current company, not the archived one

    # creating is all or nothing: one bad person and nobody is created
    good = [{k: ravi[k] for k in ("row", "username", "display_name", "role", "company_ids", "totp_required")}]
    r = client.post("/api/users/bulk", headers=auth(admin), json={"users": [*good, {**one, "username": "ravi.k"}]})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "rows_have_problems", r.text
    assert len(client.get("/api/users", headers=auth(admin)).json()) == 2

    people_in = [
        *good,
        {"username": "neha", "display_name": "Neha Shah", "role": "firm_admin", "company_ids": [ids["Old Client"]]},
        {"username": "meera", "display_name": "Meera Iyer", "role": "user", "password": "Lotus-Start-2026"},
    ]
    r = client.post("/api/users/bulk", headers=auth(admin), json={"users": people_in})
    assert r.status_code == 201, r.text
    made = {u["username"]: u for u in r.json()["users"]}
    assert made["ravi.k"]["password_made_here"] is True
    assert made["meera"]["password_made_here"] is False and made["meera"]["temporary_password"] == "Lotus-Start-2026"
    assert made["neha"]["company_ids"] is None  # a Firm Admin sees every company
    assert sorted(made["ravi.k"]["company_ids"]) == sorted(good[0]["company_ids"])
    assert made["ravi.k"]["must_change_password"]
    pw = made["ravi.k"]["temporary_password"]
    assert len(pw) == 14 and pw.count("-") == 2
    login = client.post("/api/auth/login", json={"username": "ravi.k", "password": pw})
    assert login.status_code == 200, login.text
    st = client.app_state  # type: ignore[attr-defined]
    with st.sessionmaker() as db:
        rows = db.query(AuditLog).filter(AuditLog.action == "user.created").all()
        imported = [a for a in rows if (a.details or {}).get("source") == "import"]
        assert sorted(a.details["username"] for a in imported) == ["meera", "neha", "ravi.k"]
        assert not any(pw in json.dumps(a.details) for a in rows)
    assert client.get("/api/audit/verify", headers=auth(admin)).json()["intact"] is True

    # the same people again: every username is taken now
    r = client.post("/api/users/bulk", headers=auth(admin), json={"users": people_in})
    assert r.status_code == 422 and all(p["problems"] for p in r.json()["detail"]["people"])


def test_switching_people_on_and_off(client: TestClient) -> None:
    admin = setup_admin(client)
    me = client.get("/api/auth/me", headers=auth(admin)).json()
    r = client.patch(f"/api/users/{me['id']}", headers=auth(admin), json={"active": False})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "self"
    uid, tok = _staff(client, admin, "ravi", [])
    r = client.patch(f"/api/users/{uid}", headers=auth(admin), json={"active": False})
    assert r.status_code == 200 and r.json()["active"] is False
    assert client.get("/api/auth/me", headers=auth(tok)).status_code == 401  # signed out at once
    assert client.post("/api/auth/login", json={"username": "ravi", "password": "Kite-Run-Pass-7"}).status_code != 200
    r = client.patch(f"/api/users/{uid}", headers=auth(admin), json={"active": True})
    assert r.status_code == 200 and r.json()["active"] is True
    assert client.post("/api/auth/login", json={"username": "ravi", "password": "Kite-Run-Pass-7"}).status_code == 200


def test_audit_log_filters(client: TestClient) -> None:
    admin = setup_admin(client)
    get = lambda **params: client.get("/api/audit", headers=auth(admin), params=params)  # noqa: E731
    assert client.post("/api/companies", headers=auth(admin), json={"name": "Annapurna Foods"}).status_code == 201
    assert client.post("/api/companies", headers=auth(admin), json={"name": "Kaveri Textiles"}).status_code == 201
    _uid, ravi = _staff(client, admin, "ravi", [])
    everything = get(limit=1000).json()
    assert len(everything) >= 5

    # who
    assert client.get("/api/audit/people", headers=auth(admin)).json() == ["admin", "ravi"]
    assert client.get("/api/audit/people", headers=auth(ravi)).status_code == 403
    mine = get(user="ravi").json()
    assert mine and all(e["user"] == "ravi" for e in mine)
    assert get(user="nobody").json() == []

    # search: every word, in who, what or the details; wildcards are plain text
    found = get(q="annapurna").json()
    assert [e["action"] for e in found] == ["company.created"]
    assert get(q="ANNAPURNA foods").json() == found
    assert get(q="annapurna kaveri").json() == []
    assert {e["action"] for e in get(q="company.created").json()} == {"company.created"}
    for q in ("%", "_x_", "\\"):
        assert get(q=q).json() == [], q

    # Indian days
    today = datetime.now(ZoneInfo("Asia/Kolkata")).date()
    yesterday = date.fromordinal(today.toordinal() - 1)
    assert len(get(limit=1000, date_from=today.isoformat(), date_to=today.isoformat()).json()) == len(everything)
    assert get(date_to=yesterday.isoformat()).json() == []
    r = get(date_from=today.isoformat(), date_to=yesterday.isoformat())
    assert r.status_code == 422 and r.json()["detail"]["code"] == "invalid_request"

    # oldest first, page by page
    first = get(order="oldest", limit=2).json()
    assert first[0]["action"] == "setup.first_admin" and first[0]["id"] < first[1]["id"]
    second = get(order="oldest", limit=2, after_id=first[-1]["id"]).json()
    assert second and second[0]["id"] > first[-1]["id"]
    assert [e["id"] for e in get(order="oldest", limit=1000).json()] == sorted(e["id"] for e in everything)
    assert get(order="sideways").status_code == 422
