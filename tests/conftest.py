"""Shared test fixtures.

The synthetic invoice generator lives in tests/synthetic-invoices (a hyphenated folder, so it is loaded by path).
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parents[1]
SYNTH_DIR = ROOT / "tests" / "synthetic-invoices"


def _load(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(f"synthetic_{name}", SYNTH_DIR / f"{name}.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="session")
def synth() -> ModuleType:
    return _load("generate")


@pytest.fixture(scope="session")
def synth_eval() -> ModuleType:
    return _load("evaluate")


class LicenseKit:
    """Issues licences signed with a throw-away Ed25519 key created for one test (never a production key)."""

    def __init__(self, root: Path) -> None:
        import base64
        import json

        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

        self.key = Ed25519PrivateKey.generate()
        raw = self.key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        self.keyring_path = root / "keyring.json"
        self.keyring_path.write_text(
            json.dumps({"keys": [{"key_id": "test-1", "public_key": base64.b64encode(raw).decode(), "test": True}]})
        )

    def payload(self, installation_id: str | None, **over: object) -> dict[str, object]:
        from datetime import UTC, datetime, timedelta

        now = datetime.now(UTC)
        p: dict[str, object] = {
            "format": 1,
            "key_id": "test-1",
            "license_id": "lic_test",
            "firm_id": "firm_test",
            "firm_name": "Test Firm",
            "plan": "standard",
            "seats": 10,
            "installation_id": installation_id,
            "issued_at": now.isoformat(),
            "valid_from": (now - timedelta(days=1)).isoformat(),
            "valid_until": (now + timedelta(days=30)).isoformat(),
            "grace_days": 15,
            "status": "active",
        }
        p.update(over)
        return p

    def issue(self, installation_id: str | None, prefix: str = "IPL1", **over: object) -> str:
        from license_agent.envelope import sign

        return sign(self.payload(installation_id, **over), prefix, self.key)

    def sign_raw(self, payload: dict[str, object], prefix: str) -> str:
        from license_agent.envelope import sign

        return sign(payload, prefix, self.key)


@pytest.fixture
def license_kit(tmp_path: Path) -> LicenseKit:
    return LicenseKit(tmp_path)
