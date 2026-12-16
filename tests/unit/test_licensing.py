"""License agent: signed envelopes, the offline state machine, clock rollback and the network contract."""

from __future__ import annotations

import base64
import hashlib
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from license_agent.agent import Agent, AgentError, ControlPlane, UpdateRequired
from license_agent.envelope import EnvelopeError, b64url_encode, public_key_from_b64, verify
from license_agent.licence import LicenseStore, State, current_status, evaluate, load_keyring

ROOT = Path(__file__).resolve().parents[2]
NOW = datetime.now(UTC)


def ring(kit: Any) -> dict[str, Any]:
    return load_keyring(kit.keyring_path, allow_test_keys=True)


# ------------------------------------------------------------------------------------------ envelope
def test_envelope_roundtrip_and_tampering(license_kit: Any) -> None:
    tok = license_kit.issue("inst_x")
    assert verify(tok, "IPL1", ring(license_kit))["firm_name"] == "Test Firm"
    prefix, body, sig = tok.split(".")
    forged = json.loads(base64.urlsafe_b64decode(body + "=="))
    forged["seats"] = 999
    bad = f"{prefix}.{b64url_encode(json.dumps(forged).encode())}.{sig}"
    with pytest.raises(EnvelopeError, match="bad signature"):
        verify(bad, "IPL1", ring(license_kit))
    with pytest.raises(EnvelopeError):
        verify(tok, "IPM1", ring(license_kit))  # a licence is not a manifest
    with pytest.raises(EnvelopeError, match="unknown key"):
        verify(tok, "IPL1", {})
    for junk in ("", "IPL1", "IPL1.!!.!!", "IPL1.e30.AAAA", "x" * 70000):
        with pytest.raises(EnvelopeError):
            verify(junk, "IPL1", ring(license_kit))


def test_test_keys_are_ignored_unless_allowed(license_kit: Any) -> None:
    assert load_keyring(license_kit.keyring_path) == {}
    assert set(load_keyring(license_kit.keyring_path, allow_test_keys=True)) == {"test-1"}


def test_shipped_keyring_contains_no_test_keys() -> None:
    data = json.loads((ROOT / "services/licensing/src/license_agent/keyring.json").read_text())
    assert not [k for k in data["keys"] if k.get("test")]


# ------------------------------------------------------------------------------------------ states
@pytest.mark.parametrize(
    ("over", "now_shift", "expected"),
    [
        ({}, timedelta(0), State.ACTIVE),
        ({"status": "suspended"}, timedelta(0), State.SUSPENDED),
        ({}, timedelta(days=35), State.GRACE),  # valid_until = +30 d, grace 15 d
        ({}, timedelta(days=46), State.EXPIRED),
        ({"valid_from": (NOW + timedelta(days=5)).isoformat()}, timedelta(0), State.NOT_YET_VALID),
        ({"issued_at": (NOW + timedelta(days=3)).isoformat()}, timedelta(0), State.CLOCK_ERROR),
    ],
)
def test_licence_states(license_kit: Any, over: dict[str, Any], now_shift: timedelta, expected: State) -> None:
    tok = license_kit.issue("inst_a", **over)
    st, _ = evaluate(tok, ring(license_kit), "inst_a", NOW + now_shift, None)
    assert st.state == expected
    assert st.read_only == (expected not in (State.ACTIVE, State.GRACE))


def test_wrong_installation_and_garbage(license_kit: Any) -> None:
    st, _ = evaluate(license_kit.issue("inst_a"), ring(license_kit), "inst_b", NOW, None)
    assert st.state == State.INVALID and st.read_only
    st, _ = evaluate("IPL1.garbage.x", ring(license_kit), "inst_b", NOW, None)
    assert st.state == State.INVALID
    st, _ = evaluate(None, ring(license_kit), "inst_b", NOW, None)
    assert st.state == State.UNLICENSED and st.read_only


def test_clock_rollback_detected_and_mac_protected(tmp_path: Path, license_kit: Any) -> None:
    store = LicenseStore(tmp_path)
    iid = store.installation_id()
    store.save_token(license_kit.issue(iid))
    assert current_status(store, ring(license_kit), NOW).state == State.ACTIVE
    store.advance_clock(NOW + timedelta(days=10))  # the server once saw a later date
    assert current_status(store, ring(license_kit), NOW).state == State.CLOCK_ERROR  # clock set back 10 days
    assert current_status(store, ring(license_kit), NOW + timedelta(days=10)).state == State.ACTIVE
    # editing the stored time breaks its MAC: it is ignored, not trusted
    data = json.loads((store.dir / "clock.json").read_text())
    data["t"] = (NOW - timedelta(days=400)).isoformat()
    (store.dir / "clock.json").write_text(json.dumps(data))
    assert store.trusted_time() is None
    # the high-water mark never moves backwards on its own
    store.advance_clock(NOW + timedelta(days=20))
    store.advance_clock(NOW)
    assert store.trusted_time() == NOW + timedelta(days=20)


def test_installation_id_is_random_and_stable(tmp_path: Path) -> None:
    a = LicenseStore(tmp_path / "a").installation_id()
    assert a == LicenseStore(tmp_path / "a").installation_id()
    assert a != LicenseStore(tmp_path / "b").installation_id()
    assert a.startswith("inst_") and len(a) == 37


# ------------------------------------------------------------------------------------------ network contract
class FakePlane:
    """A stand-in control plane that records exactly what the agent sends."""

    def __init__(self, kit: Any, iid_override: str | None = None) -> None:
        self.kit, self.iid_override = kit, iid_override
        self.bodies: list[tuple[str, dict[str, Any]]] = []
        self.manifest: str | None = None
        self.files: dict[str, bytes] = {}
        self.refusals: dict[str, tuple[int, dict[str, Any]]] = {}  # path -> (status, JSON body)
        self.gets: list[str] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "GET":
            self.gets.append(path)
        if path in self.refusals:
            code, err = self.refusals[path]
            return httpx.Response(code, json=err)
        if request.method == "POST":
            body = json.loads(request.content)
            self.bodies.append((path, body))
            iid = self.iid_override or body["installation_id"]
            tok = self.kit.issue(iid, license_id="lic_42")
            return httpx.Response(200, json={"token": tok, "server_time": datetime.now(UTC).isoformat()})
        if path == "/api/v1/releases/manifest":
            return httpx.Response(200, json={"manifest": self.manifest})
        if path in self.files:
            return httpx.Response(200, content=self.files[path])
        return httpx.Response(404)


def make_agent(tmp_path: Path, kit: Any, plane: FakePlane) -> Agent:
    client = httpx.Client(transport=httpx.MockTransport(plane.handler))
    cp = ControlPlane("https://licensing.example.test", client=client)
    return Agent(LicenseStore(tmp_path), ring(kit), cp, "0.1.0", updates_dir=tmp_path / "updates")


def test_activation_sends_only_allowlisted_fields(tmp_path: Path, license_kit: Any) -> None:
    plane = FakePlane(license_kit)
    agent = make_agent(tmp_path, license_kit, plane)
    agent.store.record_seats(4)
    p = agent.activate("abcd-efgh-2345-6789")
    assert p.license_id == "lic_42"
    path, body = plane.bodies[0]
    assert path == "/api/v1/licenses/activate"
    assert set(body) == {"license_key", "installation_id", "app_version"}
    assert body["license_key"] == "ABCD-EFGH-2345-6789"
    assert current_status(agent.store, ring(license_kit)).state == State.ACTIVE
    agent.refresh()
    path, body = plane.bodies[1]
    assert set(body) == {"license_id", "installation_id", "app_version", "seats_in_use"}
    assert body["seats_in_use"] == 4
    assert agent.store.take_peak_seats() == 0  # the peak is reset after it is reported


def test_licence_for_another_installation_is_refused(tmp_path: Path, license_kit: Any) -> None:
    agent = make_agent(tmp_path, license_kit, FakePlane(license_kit, iid_override="inst_" + "1" * 32))
    with pytest.raises(AgentError):
        agent.activate("ABCD-EFGH-2345-6789")
    assert agent.store.token() is None


def test_requests_through_the_store(tmp_path: Path, license_kit: Any) -> None:
    agent = make_agent(tmp_path, license_kit, FakePlane(license_kit))
    rid = agent.store.submit("activate", license_key="ABCD-EFGH-2345-6789")
    bad = agent.store.submit("activate", license_key="not a key")
    agent.tick()
    assert agent.store.take_result(rid) == {"ok": True, "license_id": "lic_42"}
    assert agent.store.take_result(bad)["ok"] is False  # type: ignore[index]
    assert not list(agent.store.requests.iterdir())  # the licence key is not left on disk


def test_https_required() -> None:
    with pytest.raises(AgentError):
        ControlPlane("http://licensing.example.test")
    ControlPlane("http://127.0.0.1:9000")  # loopback allowed for local testing


def _manifest(kit: Any, artifact: bytes, **over: Any) -> dict[str, Any]:
    m = {
        "format": 1,
        "key_id": "test-1",
        "channel": "stable",
        "version": "0.2.0",
        "released_at": NOW.isoformat(),
        "min_supported_version": "0.1.0",
        "notes": "Fixes.",
        "rollback_to": None,
        "artifacts": [
            {
                "name": "InvoiceParser-Setup-0.2.0.exe",
                "url": "https://licensing.example.test/dl/setup.exe",
                "sha256": hashlib.sha256(artifact).hexdigest(),
                "size": len(artifact),
            }
        ],
    }
    m.update(over)
    return m


def test_update_manifest_verified_and_artifact_hash_checked(tmp_path: Path, license_kit: Any) -> None:
    plane = FakePlane(license_kit)
    payload = b"MZ fake installer bytes"
    plane.files["/dl/setup.exe"] = payload
    plane.manifest = license_kit.sign_raw(_manifest(license_kit, payload), "IPM1")
    agent = make_agent(tmp_path, license_kit, plane)
    info = agent.check_updates()
    assert info and info["newer"] and info["sha256_verified"]
    assert Path(info["downloaded_path"]).read_bytes() == payload

    # a download that does not match the signed hash is deleted
    plane.files["/dl/setup.exe"] = b"MZ tampered!!!!!!!!!!!"
    plane.manifest = license_kit.sign_raw(_manifest(license_kit, payload, version="0.3.0"), "IPM1")
    with pytest.raises(AgentError):
        agent.check_updates()
    assert not list((tmp_path / "updates").glob("0.3.0-*"))

    # a manifest signed by anyone else is rejected
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from license_agent.envelope import sign

    plane.manifest = sign(_manifest(license_kit, payload), "IPM1", Ed25519PrivateKey.generate())
    with pytest.raises(AgentError):
        agent.check_updates()


def test_no_release_on_the_channel_is_not_an_error(tmp_path: Path, license_kit: Any) -> None:
    """404 from the manifest endpoint means nothing is published (or every release was withdrawn): the agent clears
    what it showed before instead of keeping a stale update next to an error."""
    plane = FakePlane(license_kit)
    payload = b"MZ fake installer bytes"
    plane.files["/dl/setup.exe"] = payload
    plane.manifest = license_kit.sign_raw(_manifest(license_kit, payload), "IPM1")
    agent = make_agent(tmp_path, license_kit, plane)
    rid = agent.store.submit("check_updates")
    agent.tick(NOW)
    assert agent.store.take_result(rid) == {"ok": True}
    assert agent.store.agent_status()["update"]["version"] == "0.2.0"

    plane.refusals["/api/v1/releases/manifest"] = (404, {"error": "no_release"})
    assert agent.check_updates() is None
    rid = agent.store.submit("check_updates")
    agent.tick(NOW)
    assert agent.store.take_result(rid) == {"ok": True}
    st = agent.store.agent_status()
    assert st["update"] is None and st["last_update_error"] is None


def test_manual_update_check_records_and_clears_its_error(tmp_path: Path, license_kit: Any) -> None:
    plane = FakePlane(license_kit)
    plane.refusals["/api/v1/releases/manifest"] = (503, {"error": "unavailable"})
    agent = make_agent(tmp_path, license_kit, plane)
    rid = agent.store.submit("check_updates")
    agent.tick(NOW)
    assert agent.store.take_result(rid) == {"ok": False, "error": "Update server answered 503."}
    assert agent.store.agent_status()["last_update_error"] == "Update server answered 503."
    del plane.refusals["/api/v1/releases/manifest"]
    plane.refusals["/api/v1/releases/manifest"] = (404, {"error": "no_release"})
    rid = agent.store.submit("check_updates")
    agent.tick(NOW)
    assert agent.store.take_result(rid) == {"ok": True}
    assert agent.store.agent_status()["last_update_error"] is None


# ------------------------------------------------------------------------------------------ no end date, updates_until
def test_licence_without_end_date_stays_active(license_kit: Any) -> None:
    tok = license_kit.issue("inst_a", valid_until=None, updates_until=(NOW + timedelta(days=365)).isoformat())
    for shift in (timedelta(0), timedelta(days=400), timedelta(days=3650)):
        st, p = evaluate(tok, ring(license_kit), "inst_a", NOW + shift, None)
        assert st.state == State.ACTIVE and not st.read_only
        assert st.valid_until is None and st.grace_until is None
        assert p is not None and st.updates_until == p.updates_until
    # the other rules still apply
    sus = license_kit.issue("inst_a", valid_until=None, status="suspended")
    assert evaluate(sus, ring(license_kit), "inst_a", NOW, None)[0].state == State.SUSPENDED
    later = license_kit.issue("inst_a", valid_until=None, valid_from=(NOW + timedelta(days=5)).isoformat())
    assert evaluate(later, ring(license_kit), "inst_a", NOW, None)[0].state == State.NOT_YET_VALID
    assert evaluate(tok, ring(license_kit), "inst_a", NOW, NOW + timedelta(days=10))[0].state == State.CLOCK_ERROR


def test_licence_without_updates_until_field_parses(license_kit: Any) -> None:
    """Licences issued before updates_until existed carry no such field: every update is included."""
    st, p = evaluate(license_kit.issue("inst_a"), ring(license_kit), "inst_a", NOW, None)
    assert st.state == State.ACTIVE and p is not None and p.updates_until is None and st.updates_until is None
    assert st.grace_until == p.valid_until + timedelta(days=15)  # type: ignore[operator]


def _install_licence(agent: Agent, kit: Any, **over: Any) -> None:
    agent.store.save_token(kit.issue(agent.store.installation_id(), **over))


def test_update_not_included_is_not_downloaded(tmp_path: Path, license_kit: Any) -> None:
    plane = FakePlane(license_kit)
    payload = b"MZ fake installer bytes"
    plane.files["/dl/setup.exe"] = payload
    plane.manifest = license_kit.sign_raw(_manifest(license_kit, payload), "IPM1")  # released NOW
    agent = make_agent(tmp_path, license_kit, plane)
    _install_licence(agent, license_kit, updates_until=(NOW - timedelta(days=1)).isoformat())
    info = agent.check_updates()
    assert info is not None and info["newer"] and info["included"] is False
    assert info["updates_until"] == (NOW - timedelta(days=1)).isoformat()
    assert "downloaded_path" not in info and "file" not in info and "sha256_verified" not in info
    assert "/dl/setup.exe" not in plane.gets  # nothing was fetched
    assert not (tmp_path / "updates").exists() or not list((tmp_path / "updates").iterdir())
    # a release it does not include cannot be required of it
    plane.manifest = license_kit.sign_raw(_manifest(license_kit, payload, min_supported_version="0.2.0"), "IPM1")
    info = agent.check_updates()
    assert info is not None and info["must_update"] is False and info["included"] is False


def test_update_included_until_date_is_downloaded_with_file_details(tmp_path: Path, license_kit: Any) -> None:
    plane = FakePlane(license_kit)
    payload = b"MZ fake installer bytes"
    plane.files["/dl/setup.exe"] = payload
    plane.manifest = license_kit.sign_raw(_manifest(license_kit, payload, min_supported_version="0.2.0"), "IPM1")
    agent = make_agent(tmp_path, license_kit, plane)
    _install_licence(agent, license_kit, valid_until=None, updates_until=(NOW + timedelta(days=1)).isoformat())
    info = agent.check_updates()
    assert info is not None and info["included"] is True and info["must_update"] is True
    assert info["sha256"] == hashlib.sha256(payload).hexdigest() and info["size"] == len(payload)
    assert info["file"] == Path(info["downloaded_path"]).name and info["file"].startswith("0.2.0-")
    assert (tmp_path / "updates" / info["file"]).read_bytes() == payload
    assert info["sha256_verified"] is True and info["authenticode"] in {"valid", "invalid", "unsigned", "not_checked"}


def test_refresh_426_keeps_the_licence_and_records_update_required(tmp_path: Path, license_kit: Any) -> None:
    plane = FakePlane(license_kit)
    agent = make_agent(tmp_path, license_kit, plane)
    agent.activate("ABCD-EFGH-2345-6789")
    token = agent.store.token()
    plane.refusals["/api/v1/licenses/refresh"] = (
        426,
        {
            "error": "update_required",
            "message": "Install version 0.3.0 to keep renewing.",
            "min_supported_version": "0.3.0",
        },
    )
    with pytest.raises(UpdateRequired) as e:
        agent.refresh()
    assert e.value.min_supported_version == "0.3.0" and "Install version 0.3.0" in str(e.value)
    agent.tick(NOW)
    status = agent.store.agent_status()
    assert status["update_required"] == {
        "min_supported_version": "0.3.0",
        "message": "Install version 0.3.0 to keep renewing.",
    }
    assert "0.3.0" in status["last_refresh_error"]
    assert agent.store.token() == token  # the current licence is kept
    assert current_status(agent.store, ring(license_kit)).state == State.ACTIVE
    # an explicit renewal check from the app reports it too
    rid = agent.store.submit("refresh")
    agent.tick(NOW)
    res = agent.store.take_result(rid)
    assert res is not None and res["ok"] is False and "0.3.0" in res["error"]
    # once a renewal is honoured again, the flag is cleared
    del plane.refusals["/api/v1/licenses/refresh"]
    agent.tick(NOW + timedelta(hours=25))
    status = agent.store.agent_status()
    assert status["update_required"] is None and status["last_refresh_error"] is None


@pytest.mark.parametrize(
    ("code", "body", "expected"),
    [
        (
            403,
            {"error": "awaiting_payment", "message": "Your plan starts when we receive the first payment."},
            "Your plan starts when we receive the first payment.",
        ),
        (403, {"error": "awaiting_payment"}, "first payment is received"),
        (403, {"error": "no_subscription"}, "no active subscription"),
        (426, {"error": "agent_too_old"}, "needs Invoice Parser 0.2.0 or later"),
        (404, {"error": "unknown_key", "message": "Unknown licence key."}, "answered 404: Unknown licence key."),
    ],
)
def test_activation_refusals_are_explained(
    tmp_path: Path, license_kit: Any, code: int, body: dict[str, Any], expected: str
) -> None:
    plane = FakePlane(license_kit)
    plane.refusals["/api/v1/licenses/activate"] = (code, body)
    agent = make_agent(tmp_path, license_kit, plane)
    with pytest.raises(AgentError) as e:
        agent.activate("ABCD-EFGH-2345-6789")
    assert expected in str(e.value) and not isinstance(e.value, UpdateRequired)
    assert agent.store.token() is None
    rid = agent.store.submit("activate", license_key="ABCD-EFGH-2345-6789")
    agent.tick(NOW)
    res = agent.store.take_result(rid)
    assert res is not None and res["ok"] is False and expected in res["error"]


def test_cross_language_vectors_from_control_plane() -> None:
    """Tokens signed by the control plane (TypeScript) must verify and parse here, and tampered ones must not."""
    from license_agent.agent import ManifestPayload
    from license_agent.licence import LicensePayload

    vec = ROOT / "apps/superadmin/test-vectors/license.json"
    if not vec.exists():
        pytest.skip("control plane test vector not generated yet")
    data = json.loads(vec.read_text(encoding="utf-8"))
    kp = data["test_keypair"]
    keyring = {kp["key_id"]: public_key_from_b64(kp["public_key_raw_b64"])}

    lic = data["license"]
    payload = verify(lic["token"], "IPL1", keyring)
    assert payload == lic["payload"]
    p = LicensePayload.model_validate(payload)
    assert p.firm_name.endswith("₹") and p.valid_until == datetime(2027, 3, 31, 18, 30, tzinfo=UTC)
    status, _ = evaluate(lic["token"], keyring, p.installation_id or "", datetime(2026, 6, 1, tzinfo=UTC), None)
    assert status.state == State.ACTIVE and status.seats == 5
    status, _ = evaluate(lic["token"], keyring, "inst_other", datetime(2026, 6, 1, tzinfo=UTC), None)
    assert status.state == State.INVALID

    sus = data["license_suspended"]
    status, _ = evaluate(sus["token"], keyring, "inst_test_0001", datetime(2026, 6, 2, tzinfo=UTC), None)
    assert status.state == State.SUSPENDED and status.read_only

    man = data["manifest"]
    m = ManifestPayload.model_validate(verify(man["token"], "IPM1", keyring))
    assert m.version == man["payload"]["version"] and len(m.artifacts) == 1
    with pytest.raises(EnvelopeError):
        verify(man["token"], "IPL1", keyring)  # a manifest is never accepted as a licence

    for bad in data["invalid_tokens"]:
        prefix = bad["token"].split(".", 1)[0]  # checked against its own prefix: fails on its defect, not the prefix
        with pytest.raises(EnvelopeError):
            verify(bad["token"], prefix if prefix in {"IPL1", "IPM1"} else "IPL1", keyring)


def test_service_config_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from local_api.config import settings_from_env

    cfg = tmp_path / "service.env"
    cfg.write_text(
        "# written by the installer\nIP_DATA_DIR="
        + str(tmp_path / "d")
        + "\nIP_DATABASE_URL=postgresql+psycopg://ip:secret@127.0.0.1/ip\nIP_WORKERS=3\nPATH=ignored\n"
    )
    monkeypatch.setenv("IP_CONFIG_FILE", str(cfg))
    monkeypatch.delenv("IP_DATA_DIR", raising=False)
    monkeypatch.setenv("IP_WORKERS", "2")  # the environment overrides the file
    s = settings_from_env()
    assert s.data_dir == tmp_path / "d" and s.workers == 2 and s.db_url.startswith("postgresql")
