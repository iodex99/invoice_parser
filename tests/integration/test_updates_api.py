"""Licence details and updates in the local API: no end date, updates_until, and the Install update hand-over to the
installer's scheduled task (a fake runner here; nothing is installed and nothing leaves the machine)."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

pytest.importorskip("local_api")

from license_agent.licence import LicenseStore
from local_api.app import create_app
from local_api.config import Settings
from local_api.db import AuditLog
from local_api.updater import UpdaterUnavailable
from sqlalchemy import select

ADMIN_PW = "Correct-Horse-42"
INSTALLER = b"MZ fake installer bytes for the update test"


@pytest.fixture
def settings(tmp_path: Path, license_kit: Any) -> Settings:
    s = Settings(
        data_dir=tmp_path / "data",
        run_worker=False,
        allowed_hosts=["testserver"],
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
        yield c


class FakeRunner:
    def __init__(self, error: str | None = None) -> None:
        self.calls = 0
        self.error = error

    def __call__(self) -> None:
        self.calls += 1
        if self.error:
            raise UpdaterUnavailable(self.error)


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def setup_admin(c: TestClient) -> str:
    r = c.post("/api/setup", json={"username": "admin", "display_name": "Firm Admin", "password": ADMIN_PW})
    assert r.status_code == 201, r.text
    return str(r.json()["token"])


def staff(c: TestClient, admin: str) -> str:
    r = c.post(
        "/api/users",
        headers=auth(admin),
        json={"username": "ravi", "display_name": "Ravi", "role": "user", "password": "Temp-Pass-991"},
    )
    assert r.status_code == 201, r.text
    tok = c.post("/api/auth/login", json={"username": "ravi", "password": "Temp-Pass-991"}).json()["token"]
    r = c.post(
        "/api/auth/change-password",
        headers=auth(tok),
        json={"current_password": "Temp-Pass-991", "new_password": "Kite-Run-Pass-7"},
    )
    assert r.status_code == 204
    return str(tok)


def gate(c: TestClient) -> Any:
    return c.app.state.ip.license  # type: ignore[attr-defined]


def downloaded(settings: Settings, *, version: str = "0.9.0", included: bool = True, **over: Any) -> dict[str, Any]:
    """Agent status as the license agent leaves it after downloading and verifying an update."""
    name = f"{version}-InvoiceParser-Setup.exe"
    settings.updates_dir.mkdir(parents=True, exist_ok=True)
    (settings.updates_dir / name).write_bytes(INSTALLER)
    update = {
        "version": version,
        "released_at": datetime.now(UTC).isoformat(),
        "notes": "Faster reading of scanned bills.",
        "min_supported_version": "0.1.0",
        "rollback_to": None,
        "newer": True,
        "must_update": False,
        "included": included,
        "updates_until": None,
        "downloaded_path": str(settings.updates_dir / name),
        "file": name,
        "sha256": hashlib.sha256(INSTALLER).hexdigest(),
        "size": len(INSTALLER),
        "sha256_verified": True,
        "authenticode": "valid",
    }
    update.update(over)
    LicenseStore(settings.data_dir).save_agent_status(
        {"update": update, "last_update_check_at": datetime.now(UTC).isoformat(), "last_update_error": None}
    )
    return update


def audit_actions(c: TestClient) -> list[tuple[str, dict[str, Any]]]:
    with c.app.state.ip.sessionmaker() as db:  # type: ignore[attr-defined]
        rows = db.execute(select(AuditLog).order_by(AuditLog.id)).scalars()
        return [(r.action, dict(r.details or {})) for r in rows if r.action.startswith("update.")]


# ------------------------------------------------------------------------------------------ licence details
def test_licence_without_end_date_and_updates_until(client: TestClient, settings: Settings, license_kit: Any) -> None:
    admin = setup_admin(client)
    store = LicenseStore(settings.data_dir)
    until = datetime(2027, 3, 31, 18, 30, tzinfo=UTC)
    store.save_token(license_kit.issue(store.installation_id(), valid_until=None, updates_until=until.isoformat()))
    gate(client).status(fresh=True)
    out = client.get("/api/license", headers=auth(admin)).json()
    assert out["state"] == "active" and out["read_only"] is False
    assert out["valid_until"] is None and out["grace_until"] is None
    assert out["updates_until"] == until.isoformat()
    tok = staff(client, admin)
    lic = client.get("/api/license", headers=auth(tok)).json()
    assert lic["state"] == "active" and lic["valid_until"] is None


# ------------------------------------------------------------------------------------------ GET /api/updates
def test_updates_info_and_apply_status(client: TestClient, settings: Settings) -> None:
    admin = setup_admin(client)
    out = client.get("/api/updates", headers=auth(admin)).json()
    assert out["current_version"] == settings.app_version == "0.7.1"
    assert out["update"] is None and out["apply"] is None and out["update_required"] is None

    downloaded(settings)
    status = LicenseStore(settings.data_dir).agent_status()
    status["update_required"] = {"min_supported_version": "0.9.0", "message": "Install the latest update."}
    LicenseStore(settings.data_dir).save_agent_status(status)
    settings.update_dir.mkdir(parents=True, exist_ok=True)
    result = {"version": "0.9.0", "status": "failed", "message": "Signature check failed.", "finished_at": None}
    (settings.update_dir / "apply-result.json").write_text(json.dumps({**result, "extra": "ignored"}))

    out = client.get("/api/updates", headers=auth(admin)).json()
    upd = out["update"]
    assert upd["version"] == "0.9.0" and upd["notes"] == "Faster reading of scanned bills."
    assert upd["downloaded"] is True and upd["included"] is True and upd["authenticode"] == "valid"
    assert upd["newer"] is True and upd["must_update"] is False and upd["rollback_to"] is None
    assert "downloaded_path" not in upd  # the server's folder layout is not needed by the app
    assert out["update_required"] == {"min_supported_version": "0.9.0", "message": "Install the latest update."}
    assert out["apply"] == {**result, "step": None}

    tok = staff(client, admin)
    assert client.get("/api/updates", headers=auth(tok)).status_code == 403


def test_updates_info_from_an_agent_before_entitlement_checks(client: TestClient, settings: Settings) -> None:
    """A status written by an older agent has no ``included``: treated as included (it had no updates_until)."""
    admin = setup_admin(client)
    LicenseStore(settings.data_dir).save_agent_status({"update": {"version": "0.9.0", "newer": True}})
    upd = client.get("/api/updates", headers=auth(admin)).json()["update"]
    assert upd["included"] is True and upd["downloaded"] is False


# ------------------------------------------------------------------------------------------ POST /api/updates/install
def test_install_update_writes_the_request_and_starts_the_task(client: TestClient, settings: Settings) -> None:
    admin = setup_admin(client)
    upd = downloaded(settings)
    runner = FakeRunner()
    gate(client).run_update_task = runner
    before = datetime.now(UTC).replace(microsecond=0)
    r = client.post("/api/updates/install", headers=auth(admin), json={"version": "0.9.0"})
    assert r.status_code == 202, r.text
    assert runner.calls == 1
    req = json.loads((settings.data_dir / "update" / "apply-request.json").read_text(encoding="utf-8"))
    assert set(req) == {"version", "file", "sha256", "size", "requested_at"}
    assert req["version"] == "0.9.0" and req["file"] == upd["file"] and "/" not in req["file"]
    assert req["sha256"] == hashlib.sha256(INSTALLER).hexdigest() and req["size"] == len(INSTALLER)
    assert req["requested_at"].endswith("Z")
    assert datetime.fromisoformat(req["requested_at"]) >= before
    assert r.json()["apply_request"] == req
    assert not list((settings.data_dir / "update").glob("*.tmp"))  # written atomically
    assert audit_actions(client) == [("update.install_requested", {"version": "0.9.0", "ok": True})]

    # the task reports it is installing: a second request waits
    (settings.update_dir / "apply-result.json").write_text(
        json.dumps(
            {
                "version": "0.9.0",
                "status": "running",
                "step": "installing",
                "message": "Taking a backup.",
                "finished_at": None,
            }
        )
    )
    r = client.post("/api/updates/install", headers=auth(admin), json={"version": "0.9.0"})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "update_in_progress"
    assert runner.calls == 1
    apply = client.get("/api/updates", headers=auth(admin)).json()["apply"]
    assert apply["status"] == "running" and apply["step"] == "installing"

    # a step the task does not report is not passed on
    (settings.update_dir / "apply-result.json").write_text(
        json.dumps({"version": "0.9.0", "status": "running", "step": "<b>x</b>", "message": "", "finished_at": None})
    )
    assert client.get("/api/updates", headers=auth(admin)).json()["apply"]["step"] is None


@pytest.mark.parametrize(
    ("authenticode", "allow_unsigned", "code"),
    [
        ("invalid", False, "update_signature_invalid"),
        ("invalid", True, "update_signature_invalid"),
        ("unsigned", False, "update_unsigned"),
        ("unsigned", True, None),
        ("not_checked", False, None),
    ],
)
def test_install_update_follows_the_installer_signature(
    settings: Settings, authenticode: str, allow_unsigned: bool, code: str | None
) -> None:
    """The app does not offer, and the API does not start, an install the update task would refuse."""
    s = settings.model_copy(update={"allow_unsigned_updates": allow_unsigned})
    with TestClient(create_app(s)) as c:
        admin = setup_admin(c)
        downloaded(s, authenticode=authenticode)
        runner = FakeRunner()
        gate(c).run_update_task = runner
        info = c.get("/api/updates", headers=auth(admin)).json()
        r = c.post("/api/updates/install", headers=auth(admin), json={"version": "0.9.0"})
        if code is None:
            assert info["install_blocked"] is None
            assert r.status_code == 202, r.text
            assert runner.calls == 1
        else:
            assert info["install_blocked"]["code"] == code and "Ask Off Manual" in info["install_blocked"]["message"]
            assert r.status_code == 409 and r.json()["detail"]["code"] == code
            assert runner.calls == 0
            assert not (s.update_dir / "apply-request.json").exists()


def test_install_update_is_for_the_firm_admin_only(client: TestClient, settings: Settings) -> None:
    admin = setup_admin(client)
    downloaded(settings)
    runner = FakeRunner()
    gate(client).run_update_task = runner
    tok = staff(client, admin)
    r = client.post("/api/updates/install", headers=auth(tok), json={"version": "0.9.0"})
    assert r.status_code == 403
    assert client.post("/api/updates/install", json={"version": "0.9.0"}).status_code == 401
    r = client.post("/api/updates/install", headers=auth(admin), json={"version": "0.9.0", "file": "x.exe"})
    assert r.status_code == 422  # only the version is accepted; the file comes from the agent's verified status
    assert runner.calls == 0 and not (settings.update_dir / "apply-request.json").exists()


@pytest.mark.parametrize(
    ("status", "body_version", "code"),
    [
        (None, "0.9.0", "update_not_ready"),  # nothing found yet
        ({}, "0.8.0", "update_not_ready"),  # not the version the agent found
        ({"sha256_verified": False}, "0.9.0", "update_not_ready"),
        ({"file": None, "downloaded_path": None}, "0.9.0", "update_not_ready"),  # not downloaded
        ({"file": "..\\..\\evil.exe"}, "0.9.0", "update_not_ready"),
        ({"size": 5}, "0.9.0", "update_not_ready"),  # the file on disk is not the verified one
        ({"newer": False}, "0.9.0", "update_not_ready"),
        ({"included": False, "file": None, "sha256_verified": None}, "0.9.0", "update_not_included"),
    ],
)
def test_install_update_refused_without_a_verified_included_download(
    client: TestClient, settings: Settings, status: dict[str, Any] | None, body_version: str, code: str
) -> None:
    admin = setup_admin(client)
    if status is not None:
        downloaded(settings, **status)
    runner = FakeRunner()
    gate(client).run_update_task = runner
    r = client.post("/api/updates/install", headers=auth(admin), json={"version": body_version})
    assert r.status_code == 409, r.text
    assert r.json()["detail"]["code"] == code and r.json()["detail"]["message"]
    assert runner.calls == 0 and not (settings.update_dir / "apply-request.json").exists()


def test_install_update_when_the_task_cannot_start(client: TestClient, settings: Settings) -> None:
    admin = setup_admin(client)
    upd = downloaded(settings)
    gate(client).run_update_task = FakeRunner("The update task is not installed.")
    r = client.post("/api/updates/install", headers=auth(admin), json={"version": "0.9.0"})
    assert r.status_code == 409
    detail = r.json()["detail"]
    assert detail["code"] == "updater_unavailable"
    assert "Run the downloaded installer by hand" in detail["message"] and upd["file"] in detail["message"]
    assert not (settings.update_dir / "apply-request.json").exists()  # nothing left for the task to pick up later
    assert audit_actions(client) == [("update.install_requested", {"version": "0.9.0", "ok": False})]


def test_install_update_allowed_while_read_only(client: TestClient, settings: Settings, license_kit: Any) -> None:
    """A version the control plane no longer renews must be able to update itself even after the licence lapsed."""
    admin = setup_admin(client)
    store = LicenseStore(settings.data_dir)
    past = datetime.now(UTC) - timedelta(days=60)
    store.save_token(
        license_kit.issue(
            store.installation_id(),
            valid_until=past.isoformat(),
            grace_days=15,
            issued_at=(past - timedelta(days=30)).isoformat(),
        )
    )
    assert gate(client).status(fresh=True).read_only
    downloaded(settings)
    gate(client).run_update_task = FakeRunner()
    r = client.post("/api/updates/install", headers=auth(admin), json={"version": "0.9.0"})
    assert r.status_code == 202, r.text


def test_real_runner_refuses_off_windows(monkeypatch: pytest.MonkeyPatch) -> None:
    from local_api import updater

    monkeypatch.setattr(updater.platform, "system", lambda: "Linux")
    with pytest.raises(UpdaterUnavailable):
        updater.run_apply_task()
