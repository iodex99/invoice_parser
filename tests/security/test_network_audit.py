"""Network audit: document processing must never touch the network.

1. Static: only the license agent may import networking libraries.
2. Dynamic: a full upload -> extraction -> review -> export cycle runs with every socket operation trapped; any
   attempt to resolve a name or open a connection fails the test.
"""

from __future__ import annotations

import ast
import socket
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
NO_NETWORK_PACKAGES = [
    ROOT / "packages/invoice-engine/src/invoice_engine",
    ROOT / "packages/template-engine/src/tally_templates",
    ROOT / "services/local-api/src/local_api",
    ROOT / "services/ocr-worker/src/ocr_worker",
]
NETWORK_MODULES = {
    "httpx",
    "requests",
    "urllib.request",
    "urllib3",
    "http.client",
    "aiohttp",
    "ftplib",
    "smtplib",
    "websockets",
    "websocket",
    "paramiko",
    "telnetlib",
    "xmlrpc.client",
    "grpc",
}
# the local API may import the agent's offline parts; the in-process agent (development only) is imported lazily
ALLOWED = {("local_api/licensing.py", "license_agent.agent")}


def _imports(path: Path) -> Iterator[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                yield a.name
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            yield node.module


def test_processing_code_imports_no_network_libraries() -> None:
    offenders = []
    for pkg in NO_NETWORK_PACKAGES:
        for f in pkg.rglob("*.py"):
            rel = f"{pkg.name}/{f.relative_to(pkg).as_posix()}"
            for mod in _imports(f):
                root_hit = any(mod == n or mod.startswith(n + ".") for n in NETWORK_MODULES)
                agent_hit = mod.startswith("license_agent.agent") and (rel, mod) not in ALLOWED
                if root_hit or agent_hit:
                    offenders.append(f"{rel}: {mod}")
    assert offenders == []


def test_socket_use_in_processing_code_is_hostname_only() -> None:
    """``socket`` is used only to name the worker (gethostname); never to connect or resolve."""
    for pkg in NO_NETWORK_PACKAGES:
        for f in pkg.rglob("*.py"):
            tree = ast.parse(f.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "socket":
                    assert node.attr == "gethostname", f"{f}: socket.{node.attr}"
                if isinstance(node, ast.ImportFrom) and node.module == "socket":
                    assert {a.name for a in node.names} <= {"gethostname"}, f"{f}: from socket import ..."


LOOPBACK = {"127.0.0.1", "::1", "localhost"}


class NetworkTrap:
    """Fails any name resolution or connection to a non-loopback address. Loopback is allowed because the
    Windows asyncio event loop (used by the test client) builds its internal wake-up pipe from a loopback pair."""

    def __init__(self) -> None:
        self.attempts: list[str] = []

    def install(self, mp: pytest.MonkeyPatch) -> None:
        real_connect = socket.socket.connect
        real_getaddrinfo = socket.getaddrinfo

        def host_of(address: Any) -> str:
            return str(address[0]) if isinstance(address, tuple) and address else str(address)

        def connect(sock: socket.socket, address: Any) -> Any:
            if host_of(address) in LOOPBACK:
                return real_connect(sock, address)
            self.attempts.append(f"connect {address!r}")
            raise OSError("network access attempted during document processing")

        def getaddrinfo(host: Any, *args: Any, **kwargs: Any) -> Any:
            if host in LOOPBACK or host is None:
                return real_getaddrinfo(host, *args, **kwargs)
            self.attempts.append(f"getaddrinfo {host!r}")
            raise OSError("name resolution attempted during document processing")

        def refuse(kind: str) -> Any:
            def _f(*args: Any, **kwargs: Any) -> Any:
                self.attempts.append(f"{kind} {args[:2]!r}")
                raise OSError("network access attempted during document processing")

            return _f

        mp.setattr(socket.socket, "connect", connect)
        mp.setattr(socket, "getaddrinfo", getaddrinfo)
        mp.setattr(socket, "gethostbyname", refuse("gethostbyname"))
        mp.setattr(socket.socket, "sendto", refuse("sendto"))


def test_full_cycle_makes_no_network_calls(
    tmp_path: Path, synth: ModuleType, license_kit: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi.testclient import TestClient
    from license_agent.licence import LicenseStore
    from local_api.app import create_app
    from local_api.config import Settings
    from local_api.processing import run_worker_once

    s = Settings(
        data_dir=tmp_path / "data",
        run_worker=False,
        allowed_hosts=["testserver"],
        license_keyring_path=str(license_kit.keyring_path),
        license_allow_test_keys=True,
    )
    store = LicenseStore(s.data_dir)
    store.save_token(license_kit.issue(store.installation_id()))
    seller = synth.SELLERS[0]
    spec = next(x for x in synth.build_corpus(12, 99) if x.seller is seller and x.title == "TAX INVOICE")
    pdf = tmp_path / "inv.pdf"
    synth.render(spec, pdf)

    trap = NetworkTrap()
    trap.install(monkeypatch)  # from here on, any socket use fails
    app = create_app(s)
    with TestClient(app) as c:
        tok = c.post("/api/setup", json={"username": "admin", "display_name": "A", "password": "Correct-Horse-42"})
        h = {"Authorization": f"Bearer {tok.json()['token']}"}
        comp = c.post("/api/companies", headers=h, json={"name": seller.name, "gstins": [seller.gstin]}).json()
        b = c.post(f"/api/companies/{comp['id']}/batches", headers=h, json={"name": "N"}).json()
        c.post(
            f"/api/batches/{b['id']}/files",
            headers=h,
            files=[("files", ("inv.pdf", pdf.read_bytes(), "application/pdf"))],
        )
        st = app.state.ip
        with st.sessionmaker() as db:
            assert run_worker_once(db, st.settings, None, st.box)
        doc = c.get("/api/documents", headers=h).json()["items"][0]
        c.get(f"/api/documents/{doc['id']}/pages/0", headers=h)
        r = c.post(f"/api/documents/{doc['id']}/approve", headers=h, json={"version": doc["version"]})
        assert r.status_code == 200, r.text
        assert c.post(f"/api/companies/{comp['id']}/exports", headers=h, json={}).status_code == 201
        assert c.post("/api/backups", headers=h).status_code == 201
    assert trap.attempts == []


@pytest.mark.slow
@pytest.mark.ocr
def test_ocr_makes_no_network_calls(tmp_path: Path, synth: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    """The OCR runtime loads bundled models only; it never downloads anything."""
    from invoice_engine.ocr import models_dir
    from invoice_engine.pipeline import process_file

    if not any(models_dir().glob("*.onnx")):
        pytest.skip("OCR models not fetched (scripts/fetch_models.py)")
    spec = synth.build_corpus(1, 5)[0]
    pdf, png = tmp_path / "a.pdf", tmp_path / "a.png"
    synth.render(spec, pdf)
    synth.rasterize(pdf, png)
    trap = NetworkTrap()
    trap.install(monkeypatch)
    res = process_file(png)
    assert res.invoices and trap.attempts == []


def test_trap_catches_outbound_attempts(monkeypatch: pytest.MonkeyPatch) -> None:
    """Guard against a trap that silently lets traffic through."""
    trap = NetworkTrap()
    trap.install(monkeypatch)
    with pytest.raises(OSError):
        socket.getaddrinfo("example.com", 443)
    s = socket.socket()
    try:
        with pytest.raises(OSError):
            s.connect(("93.184.216.34", 443))
    finally:
        s.close()
    import urllib.request

    with pytest.raises(OSError):
        urllib.request.urlopen("http://example.com", timeout=2)
    assert len(trap.attempts) == 3


def test_no_telemetry_sdk_or_exporter_installed() -> None:
    """FastAPI depends on the OpenTelemetry *API* package, which is a no-op on its own. No SDK, exporter, crash
    reporter or analytics client may be installed, so nothing can be collected or sent."""
    from importlib import metadata

    installed = {(d.metadata["Name"] or "").lower() for d in metadata.distributions()}
    forbidden = {
        n
        for n in installed
        if n.startswith(
            (
                "opentelemetry-sdk",
                "opentelemetry-exporter",
                "opentelemetry-instrumentation",
                "sentry",
                "posthog",
                "mixpanel",
                "segment-analytics",
                "bugsnag",
                "rollbar",
                "datadog",
                "ddtrace",
                "newrelic",
            )
        )
    }
    assert forbidden == set()
