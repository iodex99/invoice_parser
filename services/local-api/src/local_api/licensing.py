"""Licence enforcement inside the local API. Verification is offline. Network work (activation, renewal, update
checks) is handed to the separate license agent through ``<data>/license``; this process never calls out."""

from __future__ import annotations

import re
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from license_agent.licence import LicenseStore, State, Status, current_status, evaluate, load_keyring

from .config import Settings

# Mutations still allowed when read-only: signing in, account security, user administration, licence management,
# exports of already-approved work, downloads and backups. Data is never held hostage.
_READ_ONLY_ALLOWED = re.compile(
    r"^/api/(setup|auth/.*|license(/.*)?|updates/check|users(/.*)?|backups|companies/[^/]+/exports"
    r"|documents/[^/]+/lock)$"
)
# Deleting the firm's own documents, batches, companies and export packages is always allowed (erasure is never
# licence-gated).
_READ_ONLY_DELETE_ALLOWED = re.compile(r"^/api/(documents|exports|batches|companies)/[^/]+$")
_MUTATING = {"POST", "PUT", "PATCH", "DELETE"}


class LicenseGate:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.store = LicenseStore(settings.data_dir)
        self.keyring = load_keyring(
            Path(settings.license_keyring_path) if settings.license_keyring_path else None,
            allow_test_keys=settings.license_allow_test_keys,
        )
        self._cached: tuple[float, Status] | None = None
        self._lock = threading.Lock()
        self._agent: Any = None
        if settings.license_agent_inprocess:  # development / single-PC: run the agent's work in this process
            from license_agent import __version__ as agent_version
            from license_agent.agent import Agent, ControlPlane

            plane = ControlPlane(settings.license_server_url) if settings.license_server_url else None
            self._agent = Agent(
                self.store, self.keyring, plane, agent_version, updates_dir=settings.data_dir.parent / "updates"
            )

    def status(self, *, fresh: bool = False) -> Status:
        if not self.settings.enforce_license:
            return Status(state=State.ACTIVE, read_only=False, message="Licence checks are disabled (development).")
        with self._lock:
            now = time.monotonic()
            if not fresh and self._cached and now - self._cached[0] < 30:
                return self._cached[1]
            st = current_status(self.store, self.keyring)
            self._cached = (now, st)
            return st

    def blocks(self, method: str, path: str) -> bool:
        if method not in _MUTATING or _READ_ONLY_ALLOWED.match(path):
            return False
        if method == "DELETE" and _READ_ONLY_DELETE_ALLOWED.match(path):
            return False
        return self.status().read_only

    def import_token(self, token: str) -> Status:
        """Offline activation: a licence file obtained from the Off Manual portal on another computer."""
        st, payload = evaluate(
            token.strip(), self.keyring, self.store.installation_id(), datetime.now(UTC), self.store.trusted_time()
        )
        if payload is None or st.state in (State.INVALID, State.UNLICENSED):
            raise ValueError(st.detail or st.message)
        self.store.save_token(token.strip())
        return self.status(fresh=True)

    def ask_agent(self, kind: str, timeout: float = 45.0, **fields: Any) -> dict[str, Any]:
        rid = self.store.submit(kind, **fields)
        if self._agent is not None:
            self._agent.tick()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            res = self.store.take_result(rid)
            if res is not None:
                self.status(fresh=True)
                return res
            time.sleep(0.25)
        return {"ok": False, "error": "The license agent did not answer. Check that its service is running."}

    def agent_status(self) -> dict[str, Any]:
        return self.store.agent_status()

    def record_seats(self, in_use: int) -> None:
        self.store.record_seats(in_use)
