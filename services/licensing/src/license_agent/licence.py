"""Licence payloads, the offline state machine and clock-rollback detection (see docs/LICENSING_PROTOCOL.md)."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from pathlib import Path
from typing import Any, Literal

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .envelope import LICENSE_PREFIX, EnvelopeError, public_key_from_b64, verify

CLOCK_TOLERANCE = timedelta(hours=24)
NOT_YET_VALID_TOLERANCE = timedelta(days=1)


class LicensePayload(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)  # newer issuers may add fields; old apps ignore them
    format: Literal[1]
    key_id: str
    license_id: str
    firm_id: str
    firm_name: str = Field(max_length=256)
    plan: str = Field(max_length=64)
    seats: int = Field(ge=1, le=10000)
    installation_id: str | None
    issued_at: datetime
    valid_from: datetime
    valid_until: datetime | None  # None: the licence has no end date (never enters grace or expires)
    grace_days: int = Field(ge=0, le=365)
    status: Literal["active", "suspended"]
    updates_until: datetime | None = None  # releases dated later are not included; None: every update is included


class State(StrEnum):
    UNLICENSED = "unlicensed"
    INVALID = "invalid"
    CLOCK_ERROR = "clock_error"
    NOT_YET_VALID = "not_yet_valid"
    ACTIVE = "active"
    GRACE = "grace"
    EXPIRED = "expired"
    SUSPENDED = "suspended"


FULL_FUNCTION = {State.ACTIVE, State.GRACE}

_MESSAGES = {
    State.UNLICENSED: "No licence is installed. Activate a licence to process invoices.",
    State.INVALID: "The installed licence is not valid for this installation.",
    State.CLOCK_ERROR: "This server's clock is behind the last known time. Correct the date and time.",
    State.NOT_YET_VALID: "The licence period has not started yet.",
    State.ACTIVE: "Licence active.",
    State.GRACE: "The licence period has ended. Renew soon; the app stays fully usable until the grace period ends.",
    State.EXPIRED: "The licence has expired. The app is read-only until it is renewed; all data stays available.",
    State.SUSPENDED: "The licence is suspended. The app is read-only; all data stays available.",
}


class Status(BaseModel):
    state: State
    read_only: bool
    message: str
    firm_name: str | None = None
    plan: str | None = None
    seats: int | None = None
    license_id: str | None = None
    valid_until: datetime | None = None
    grace_until: datetime | None = None
    updates_until: datetime | None = None
    installation_id: str | None = None
    detail: str | None = None


def load_keyring(path: Path | None = None, *, allow_test_keys: bool = False) -> dict[str, Ed25519PublicKey]:
    """Public keys the app trusts. Production builds ship ``keyring.json`` produced by the release process."""
    p = path or Path(os.environ.get("IP_LICENSE_KEYRING") or Path(__file__).with_name("keyring.json"))
    if not p.exists():
        return {}
    data = json.loads(p.read_text(encoding="utf-8"))
    ring: dict[str, Ed25519PublicKey] = {}
    for k in data.get("keys", []):
        if k.get("test") and not allow_test_keys:
            continue
        ring[str(k["key_id"])] = public_key_from_b64(k["public_key"])
    return ring


def evaluate(
    token: str | None,
    keyring: dict[str, Ed25519PublicKey],
    installation_id: str,
    now: datetime,
    trusted_time: datetime | None,
) -> tuple[Status, LicensePayload | None]:
    """Compute the licence state entirely offline."""

    def st(state: State, p: LicensePayload | None = None, detail: str | None = None) -> Status:
        return Status(
            state=state,
            read_only=state not in FULL_FUNCTION,
            message=_MESSAGES[state],
            detail=detail,
            firm_name=p.firm_name if p else None,
            plan=p.plan if p else None,
            seats=p.seats if p else None,
            license_id=p.license_id if p else None,
            valid_until=p.valid_until if p else None,
            grace_until=_grace_until(p) if p else None,
            updates_until=p.updates_until if p else None,
            installation_id=installation_id,
        )

    if not token:
        return st(State.UNLICENSED), None
    try:
        raw = verify(token, LICENSE_PREFIX, keyring)
        p = LicensePayload.model_validate(raw)
    except (EnvelopeError, ValidationError) as e:
        return st(State.INVALID, detail=str(e).splitlines()[0][:200]), None
    if p.installation_id is not None and p.installation_id != installation_id:
        return st(State.INVALID, p, "issued for a different installation"), p
    if trusted_time and now < trusted_time - CLOCK_TOLERANCE:
        return st(State.CLOCK_ERROR, p), p
    if now < p.issued_at - CLOCK_TOLERANCE:
        return st(State.CLOCK_ERROR, p, "the clock is earlier than the licence's issue time"), p
    if p.status == "suspended":
        return st(State.SUSPENDED, p), p
    if now < p.valid_from - NOT_YET_VALID_TOLERANCE:
        return st(State.NOT_YET_VALID, p), p
    if p.valid_until is None or now <= p.valid_until:  # no end date: active for good once it has started
        return st(State.ACTIVE, p), p
    if now <= p.valid_until + timedelta(days=p.grace_days):
        return st(State.GRACE, p), p
    return st(State.EXPIRED, p), p


def _grace_until(p: LicensePayload) -> datetime | None:
    return p.valid_until + timedelta(days=p.grace_days) if p.valid_until is not None else None


# ------------------------------------------------------------------------------------------ local store
class LicenseStore:
    """Files under ``<data>/license``. Shared by the local API (reads, offline import) and the agent (network)."""

    def __init__(self, data_dir: Path) -> None:
        self.dir = data_dir / "license"
        self.requests = self.dir / "requests"
        self.results = self.dir / "results"
        for d in (self.dir, self.requests, self.results):
            d.mkdir(parents=True, exist_ok=True)

    # --- atomic helpers
    def _write(self, path: Path, text: str) -> None:
        tmp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)

    def _read_json(self, path: Path) -> dict[str, Any] | None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except (OSError, json.JSONDecodeError):
            return None

    # --- identity
    def installation_id(self) -> str:
        p = self.dir / "installation.json"
        data = self._read_json(p)
        if data and isinstance(data.get("installation_id"), str):
            return str(data["installation_id"])
        iid = f"inst_{secrets.token_hex(16)}"  # random: carries no information about the firm or machine
        self._write(p, json.dumps({"installation_id": iid}))
        return iid

    # --- token
    def token(self) -> str | None:
        try:
            return (self.dir / "license.tok").read_text(encoding="ascii").strip() or None
        except OSError:
            return None

    def save_token(self, token: str) -> None:
        self._write(self.dir / "license.tok", token.strip())

    # --- trusted clock (high-water mark, HMAC-protected)
    def _clock_key(self) -> bytes:
        p = self.dir / "clock.key"
        if not p.exists():
            self._write(p, secrets.token_hex(32))
        return bytes.fromhex(p.read_text(encoding="utf-8").strip())

    def trusted_time(self) -> datetime | None:
        data = self._read_json(self.dir / "clock.json")
        if not data:
            return None
        ts, mac = str(data.get("t", "")), str(data.get("mac", ""))
        expected = hmac.new(self._clock_key(), ts.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(mac, expected):
            return None
        try:
            return datetime.fromisoformat(ts)
        except ValueError:
            return None

    def advance_clock(self, *candidates: datetime | None) -> datetime | None:
        """Raise the high-water mark (never lowers it)."""
        known = self.trusted_time()
        best = max([c for c in (known, *candidates) if c is not None], default=None)
        if best is not None and best != known:
            ts = best.astimezone(UTC).isoformat()
            mac = hmac.new(self._clock_key(), ts.encode(), hashlib.sha256).hexdigest()
            self._write(self.dir / "clock.json", json.dumps({"t": ts, "mac": mac}))
        return best

    def set_clock(self, t: datetime) -> None:
        """Replace the high-water mark with authoritative time (a signed, TLS-protected server answer). This is how
        a server whose clock once jumped far ahead recovers without manual intervention."""
        ts = t.astimezone(UTC).isoformat()
        mac = hmac.new(self._clock_key(), ts.encode(), hashlib.sha256).hexdigest()
        self._write(self.dir / "clock.json", json.dumps({"t": ts, "mac": mac}))

    # --- agent status (last refresh, update availability)
    def agent_status(self) -> dict[str, Any]:
        return self._read_json(self.dir / "status.json") or {}

    def save_agent_status(self, status: dict[str, Any]) -> None:
        self._write(self.dir / "status.json", json.dumps(status, default=str, indent=1))

    # --- usage (peak concurrent seats, written by the local API)
    def record_seats(self, in_use: int) -> None:
        data = self._read_json(self.dir / "usage.json") or {}
        if in_use > int(data.get("peak", 0)):
            self._write(self.dir / "usage.json", json.dumps({"peak": in_use}))

    def take_peak_seats(self) -> int:
        data = self._read_json(self.dir / "usage.json") or {}
        self._write(self.dir / "usage.json", json.dumps({"peak": 0}))
        return int(data.get("peak", 0))

    # --- request queue (local API -> agent)
    def submit(self, kind: str, **fields: Any) -> str:
        rid = secrets.token_hex(8)
        self._write(self.requests / f"{rid}.json", json.dumps({"kind": kind, **fields}))
        return rid

    def pending(self) -> list[tuple[str, dict[str, Any]]]:
        out = []
        for p in sorted(self.requests.glob("*.json")):
            data = self._read_json(p)
            p.unlink(missing_ok=True)  # consumed even if malformed; the licence key is not kept on disk
            if data:
                out.append((p.stem, data))
        return out

    def put_result(self, rid: str, result: dict[str, Any]) -> None:
        self._write(self.results / f"{rid}.json", json.dumps(result, default=str))

    def take_result(self, rid: str) -> dict[str, Any] | None:
        p = self.results / f"{rid}.json"
        data = self._read_json(p)
        if data is not None:
            p.unlink(missing_ok=True)
        return data


def current_status(store: LicenseStore, keyring: dict[str, Ed25519PublicKey], now: datetime | None = None) -> Status:
    now = now or datetime.now(UTC)
    token = store.token()
    iid = store.installation_id()
    status, payload = evaluate(token, keyring, iid, now, store.trusted_time())
    if status.state != State.CLOCK_ERROR:
        store.advance_clock(now, payload.issued_at if payload else None)
    return status
