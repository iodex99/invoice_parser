"""The license agent: the only firm-local process that talks to the Off Manual control plane.

It runs as its own Windows service (outbound HTTPS allowed by the firewall only for this executable) and shares
nothing with the document-processing side except the ``<data>/license`` folder. It reads no documents and has no
database access. Every request body it sends is built here from an explicit field list.
"""

from __future__ import annotations

import hashlib
import logging
import os
import platform
import subprocess
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .envelope import MANIFEST_PREFIX, EnvelopeError, verify
from .licence import LicensePayload, LicenseStore, evaluate

log = logging.getLogger(__name__)
REFRESH_EVERY = timedelta(hours=24)
UPDATE_CHECK_EVERY = timedelta(hours=24)
MAX_ARTIFACT_BYTES = 2 * 1024**3


class AgentError(RuntimeError):
    pass


class UpdateRequired(AgentError):
    """The control plane refused a refresh (426 ``update_required``): this version is older than the oldest one it
    still renews, and the firm's licence includes the newer release. The current licence is kept and stays valid
    until it ends."""

    def __init__(self, message: str, min_supported_version: str | None) -> None:
        super().__init__(message)
        self.min_supported_version = min_supported_version


# Plain-language messages for refusals the control plane signals with an ``error`` code. The server's own
# ``message`` is shown when it sends one (it can name the firm's situation more precisely).
_REFUSALS = {
    "awaiting_payment": "The firm's plan starts when its first payment is received. Activate again after paying.",
    "no_subscription": "This firm has no active subscription. Ask Off Manual to set up a plan.",
    "agent_too_old": "This licence needs Invoice Parser 0.2.0 or later. Install the latest version, then activate "
    "again.",
    "update_required": "This version of Invoice Parser is no longer renewed. Install the latest update; the current "
    "licence stays valid until it ends.",
}


# ------------------------------------------------------------------------------------------ wire formats
class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ActivateRequest(_Strict):
    license_key: str = Field(pattern=r"^[A-Z0-9]{4}(-[A-Z0-9]{4}){3,7}$")
    installation_id: str = Field(pattern=r"^inst_[0-9a-f]{32}$")
    app_version: str = Field(max_length=32)


class RefreshRequest(_Strict):
    license_id: str = Field(max_length=64)
    installation_id: str = Field(pattern=r"^inst_[0-9a-f]{32}$")
    app_version: str = Field(max_length=32)
    seats_in_use: int = Field(ge=0, le=100000)


class TokenResponse(BaseModel):
    token: str
    server_time: datetime


class Artifact(BaseModel):
    name: str
    url: str
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size: int = Field(gt=0, le=MAX_ARTIFACT_BYTES)


class ManifestPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")
    format: int
    key_id: str
    channel: str
    version: str
    released_at: datetime
    min_supported_version: str
    artifacts: list[Artifact]
    notes: str = ""
    rollback_to: str | None = None


def _version_tuple(v: str) -> tuple[int, ...]:
    core = v.split("-", 1)[0].split("+", 1)[0]
    try:
        return tuple(int(x) for x in core.split("."))
    except ValueError:
        return (0,)


# ------------------------------------------------------------------------------------------ client
class ControlPlane:
    def __init__(self, base_url: str, *, client: httpx.Client | None = None, timeout: float = 20.0) -> None:
        u = urlparse(base_url)
        loopback = u.hostname in ("127.0.0.1", "localhost", "::1")
        if u.scheme != "https" and not (u.scheme == "http" and loopback):  # plain http only for local testing
            raise AgentError("The licence server URL must use HTTPS.")
        self.base = base_url.rstrip("/")
        self.host = u.hostname
        self.http = client or httpx.Client(
            timeout=timeout, verify=True, follow_redirects=False, headers={"User-Agent": "InvoiceParser-LicenseAgent"}
        )

    def _post(self, path: str, body: BaseModel) -> dict[str, Any]:
        try:
            r = self.http.post(f"{self.base}{path}", json=body.model_dump())
        except httpx.HTTPError as e:
            raise AgentError(f"Could not reach the licence server ({type(e).__name__}).") from e
        if r.status_code != 200:
            raise _refusal(r)
        data: dict[str, Any] = r.json()
        return data

    def activate(self, req: ActivateRequest) -> TokenResponse:
        return TokenResponse.model_validate(self._post("/api/v1/licenses/activate", req))

    def refresh(self, req: RefreshRequest) -> TokenResponse:
        return TokenResponse.model_validate(self._post("/api/v1/licenses/refresh", req))

    def manifest(self, channel: str, current: str) -> str | None:
        """The signed manifest, or None when the channel has no release (404)."""
        try:
            r = self.http.get(f"{self.base}/api/v1/releases/manifest", params={"channel": channel, "current": current})
        except httpx.HTTPError as e:
            raise AgentError(f"Could not reach the update server ({type(e).__name__}).") from e
        if r.status_code == 404:
            return None
        if r.status_code != 200:
            raise AgentError(f"Update server answered {r.status_code}.")
        return str(r.json()["manifest"])

    def download(self, url: str, dest: Path, expected_size: int) -> None:
        u = urlparse(url)
        if u.scheme != "https" and not (u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost")):
            raise AgentError("Update downloads must use HTTPS.")
        tmp = dest.with_suffix(dest.suffix + ".part")
        size = 0
        with self.http.stream("GET", url) as r:
            if r.status_code != 200:
                raise AgentError(f"Download failed ({r.status_code}).")
            with tmp.open("wb") as f:
                for chunk in r.iter_bytes(1 << 20):
                    size += len(chunk)
                    if size > expected_size:
                        raise AgentError("Download is larger than the manifest says.")
                    f.write(chunk)
        os.replace(tmp, dest)


def _refusal(r: httpx.Response) -> AgentError:
    """Turn a non-200 answer into an error a Firm Admin can act on."""
    try:
        body = r.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        return AgentError(f"Licence server answered {r.status_code}: {r.text[:200]}")
    code = str(body.get("error") or "")
    server_msg = str(body.get("message") or "")[:300]
    msg = server_msg or _REFUSALS.get(code) or code or r.text[:200]
    if r.status_code == 426 and code == "update_required":
        min_v = body.get("min_supported_version")
        min_s = str(min_v)[:32] if min_v else None
        if min_s and min_s not in msg:
            msg = f"{msg} (oldest version still renewed: {min_s})"
        return UpdateRequired(msg, min_s)
    if code in _REFUSALS:
        return AgentError(msg)
    return AgentError(f"Licence server answered {r.status_code}: {msg}")


def authenticode_status(path: Path) -> str:
    """'valid', 'invalid', 'unsigned' or 'not_checked' (non-Windows). Uses the OS's own signature check."""
    if platform.system() != "Windows":
        return "not_checked"
    cmd = [
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-AuthenticodeSignature -LiteralPath $env:IP_CHECK_FILE).Status",
    ]
    try:
        res = subprocess.run(
            cmd, capture_output=True, text=True, timeout=60, check=False, env={**os.environ, "IP_CHECK_FILE": str(path)}
        )
    except (OSError, subprocess.TimeoutExpired):
        return "not_checked"
    out = res.stdout.strip()
    return {"Valid": "valid", "NotSigned": "unsigned"}.get(out, "invalid")


# ------------------------------------------------------------------------------------------ agent
class Agent:
    def __init__(
        self,
        store: LicenseStore,
        keyring: dict[str, Ed25519PublicKey],
        plane: ControlPlane | None,
        app_version: str,
        *,
        updates_dir: Path | None = None,
        channel: str = "stable",
    ) -> None:
        self.store, self.keyring, self.plane = store, keyring, plane
        self.app_version, self.channel = app_version, channel
        self.updates_dir = updates_dir
        self._stop = threading.Event()

    def _accept(self, resp: TokenResponse) -> LicensePayload:
        iid = self.store.installation_id()
        status, payload = evaluate(resp.token, self.keyring, iid, resp.server_time, None)
        if payload is None:
            raise AgentError(f"The licence server sent an invalid licence ({status.detail}).")
        if payload.installation_id not in (None, iid):
            raise AgentError("The licence server sent a licence for another installation.")
        self.store.save_token(resp.token)
        self.store.set_clock(max(resp.server_time, payload.issued_at))
        return payload

    def activate(self, license_key: str) -> LicensePayload:
        if self.plane is None:
            raise AgentError("No licence server is configured. Use offline activation.")
        req = ActivateRequest(
            license_key=license_key.strip().upper(),
            installation_id=self.store.installation_id(),
            app_version=self.app_version,
        )
        return self._accept(self.plane.activate(req))

    def refresh(self) -> LicensePayload | None:
        if self.plane is None:
            return None
        token = self.store.token()
        if not token:
            return None
        _, current = evaluate(token, self.keyring, self.store.installation_id(), datetime.now(UTC), None)
        if current is None:
            return None
        req = RefreshRequest(
            license_id=current.license_id,
            installation_id=self.store.installation_id(),
            app_version=self.app_version,
            seats_in_use=self.store.take_peak_seats(),
        )
        return self._accept(self.plane.refresh(req))

    def check_updates(self) -> dict[str, Any] | None:
        if self.plane is None:
            return None
        raw = self.plane.manifest(self.channel, self.app_version)
        if raw is None:  # nothing published on this channel (or every release withdrawn): no update to offer
            return None
        try:
            m = ManifestPayload.model_validate(verify(raw, MANIFEST_PREFIX, self.keyring))
        except (EnvelopeError, ValidationError) as e:
            raise AgentError(f"The release manifest failed verification ({str(e).splitlines()[0]}).") from e
        # Entitlement: a licence with updates_until includes only releases dated on or before it. The rest are shown
        # as available with an updates renewal, and are not downloaded.
        updates_until = self._updates_until()
        included = updates_until is None or m.released_at <= updates_until
        info: dict[str, Any] = {
            "version": m.version,
            "released_at": m.released_at.isoformat(),
            "notes": m.notes[:2000],
            "min_supported_version": m.min_supported_version,
            "rollback_to": m.rollback_to,
            "newer": _version_tuple(m.version) > _version_tuple(self.app_version),
            # a firm cannot be required to install an update its licence does not include
            "must_update": included and _version_tuple(self.app_version) < _version_tuple(m.min_supported_version),
            "included": included,
            "updates_until": updates_until.isoformat() if updates_until else None,
        }
        if info["newer"] and included and self.updates_dir is not None and m.artifacts:
            art = m.artifacts[0]
            if urlparse(art.url).hostname != self.plane.host and urlparse(art.url).hostname is not None:
                # artifacts may live on a CDN; it must still be HTTPS (checked in download) and match the hash
                log.info("artifact host differs from the licence server: %s", urlparse(art.url).hostname)
            self.updates_dir.mkdir(parents=True, exist_ok=True)
            safe = "".join(c for c in art.name if c.isalnum() or c in "._-")[:100] or "update.exe"
            dest = self.updates_dir / f"{m.version}-{safe}"
            if not dest.exists() or _sha256(dest) != art.sha256:
                self.plane.download(art.url, dest, art.size)
            if _sha256(dest) != art.sha256 or dest.stat().st_size != art.size:
                dest.unlink(missing_ok=True)
                raise AgentError("The downloaded update does not match the signed manifest; it was deleted.")
            info.update(
                downloaded_path=str(dest),
                file=dest.name,
                sha256=art.sha256,
                size=art.size,
                sha256_verified=True,
                authenticode=authenticode_status(dest),
            )
        return info

    def _updates_until(self) -> datetime | None:
        """The installed licence's updates_until (signature checked; state not required, so a lapsed licence still
        knows what it included)."""
        token = self.store.token()
        if not token:
            return None
        _, payload = evaluate(token, self.keyring, self.store.installation_id(), datetime.now(UTC), None)
        return payload.updates_until if payload is not None else None

    # --- one iteration of the service loop
    def tick(self, now: datetime | None = None) -> None:
        now = now or datetime.now(UTC)
        status = self.store.agent_status()
        for rid, req in self.store.pending():
            kind = req.get("kind")
            try:
                if kind == "activate":
                    p = self.activate(str(req.get("license_key", "")))
                    self.store.put_result(rid, {"ok": True, "license_id": p.license_id})
                elif kind == "refresh":
                    try:
                        self.refresh()
                    except UpdateRequired as e:
                        _note_update_required(status, e)
                        raise
                    _note_refreshed(status, now)
                    self.store.put_result(rid, {"ok": True})
                elif kind == "check_updates":
                    status["last_update_check_at"] = now.isoformat()
                    try:
                        status["update"] = self.check_updates()
                    except AgentError as e:
                        status["last_update_error"] = str(e)[:300]
                        raise
                    status["last_update_error"] = None
                    self.store.put_result(rid, {"ok": True})
                else:
                    self.store.put_result(rid, {"ok": False, "error": "unknown request"})
            except (AgentError, ValidationError) as e:
                self.store.put_result(rid, {"ok": False, "error": str(e).splitlines()[0][:300]})
        last = _parse(status.get("last_refresh_attempt_at"))
        if self.plane is not None and (last is None or now - last >= REFRESH_EVERY):
            status["last_refresh_attempt_at"] = now.isoformat()
            try:
                self.refresh()
                _note_refreshed(status, now)
            except UpdateRequired as e:
                _note_update_required(status, e)
            except AgentError as e:
                status["last_refresh_error"] = str(e)[:300]
        last_u = _parse(status.get("last_update_check_at"))
        if self.plane is not None and (last_u is None or now - last_u >= UPDATE_CHECK_EVERY):
            status["last_update_check_at"] = now.isoformat()
            try:
                status["update"] = self.check_updates()
                status["last_update_error"] = None
            except AgentError as e:
                status["last_update_error"] = str(e)[:300]
        status["server_configured"] = self.plane is not None
        self.store.save_agent_status(status)

    def run_forever(self, poll_seconds: float = 2.0) -> None:
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception:  # keep the service alive; the next tick retries
                log.exception("license agent tick failed")
            self._stop.wait(poll_seconds)

    def stop(self) -> None:
        self._stop.set()


def _note_refreshed(status: dict[str, Any], now: datetime) -> None:
    status["last_refresh_at"], status["last_refresh_error"] = now.isoformat(), None
    status["update_required"] = None  # a renewal was honoured: this version is supported again


def _note_update_required(status: dict[str, Any], e: UpdateRequired) -> None:
    """The licence is kept (nothing was accepted); the app shows that an update is required."""
    status["update_required"] = {"min_supported_version": e.min_supported_version, "message": str(e)[:300]}
    status["last_refresh_error"] = str(e)[:300]


def _parse(s: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(s)) if s else None
    except ValueError:
        return None


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()
