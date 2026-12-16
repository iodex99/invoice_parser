"""Service configuration. Values come from environment variables (IP_*) set by the installer's service wrapper."""

from __future__ import annotations

import os
from functools import cache
from pathlib import Path

from pydantic import BaseModel, Field

from . import __version__


def _default_data_dir() -> Path:
    base = os.environ.get("PROGRAMDATA") or str(Path.home())
    return Path(base) / "InvoiceParser" / "data"


class Settings(BaseModel):
    data_dir: Path = Field(default_factory=_default_data_dir)
    database_url: str | None = None  # default: SQLite file in data_dir (development / single PC)
    host: str = "127.0.0.1"  # never 0.0.0.0: the API serves only this machine (RDP users share it)
    port: int = 8765
    session_idle_minutes: int = 30
    session_absolute_hours: int = 12
    lockout_attempts: int = 5
    lockout_minutes: int = 15
    max_upload_mb: int = 200
    worker_poll_seconds: float = 1.0
    job_max_attempts: int = 3
    workers: int = 1  # OCR is CPU-bound; raise on servers with many cores
    run_worker: bool = True
    # Host headers accepted (defence against DNS rebinding from a browser on the same machine)
    allowed_hosts: list[str] = Field(default_factory=lambda: ["127.0.0.1", "localhost"])
    auto_backup_hours: int = 24  # 0 disables automatic backups
    auto_backup_keep: int = 14
    # 0 keeps everything. Otherwise documents that are exported, rejected, duplicate or excluded, and export
    # packages, are deleted this many days after their last change (see retention.py).
    retention_days: int = 0
    license_server_url: str | None = None  # the only outbound endpoint; see docs/NETWORK_ENDPOINTS.md
    enforce_license: bool = True
    license_keyring_path: str | None = None  # default: the keyring shipped inside the license agent package
    license_allow_test_keys: bool = False
    license_agent_inprocess: bool = False  # True only for development / single-PC installs without the agent service
    app_version_override: str | None = None  # IP_APP_VERSION (stamped by the installer); default: the package version
    # IP_ALLOW_UNSIGNED_UPDATES=1 (installer switch /ALLOWUNSIGNEDUPDATES, test builds only): the update task then
    # installs an installer without a publisher signature. Mirrored here so the app does not offer what it refuses.
    allow_unsigned_updates: bool = False
    # Phone capture (docs/PHONE_CAPTURE.md). Off unless the administrator gives the server's office-network
    # address. A second listener on that address serves only the phone capture page, never the API.
    capture_host: str | None = None
    capture_port: int = 8766
    capture_tls_cert: Path | None = None  # the firm's own certificate for the address, if it has one
    capture_tls_key: Path | None = None
    capture_idle_minutes: int = 10  # a QR code not used for this long stops working
    capture_max_minutes: int = 30  # and none works for longer than this
    capture_max_photo_mb: int = 20
    capture_max_pages: int = 10  # pages of one invoice
    capture_max_invoices: int = 50  # invoices in one session

    @property
    def app_version(self) -> str:
        return self.app_version_override or __version__

    @property
    def update_dir(self) -> Path:
        """Hand-over folder with the update task (apply-request.json in, apply-result.json out)."""
        return self.data_dir / "update"

    @property
    def updates_dir(self) -> Path:
        """Where the license agent puts verified installers (next to the data folder, outside backups)."""
        return self.data_dir.parent / "updates"

    @property
    def db_url(self) -> str:
        return self.database_url or f"sqlite:///{(self.data_dir / 'invoice_parser.db').as_posix()}"

    @property
    def documents_dir(self) -> Path:
        return self.data_dir / "documents"

    @property
    def exports_dir(self) -> Path:
        return self.data_dir / "exports"

    @property
    def capture_dir(self) -> Path:
        """Photos sent from a phone and not yet made into an invoice. Not backed up: they are kept for minutes."""
        return self.data_dir / "capture"

    @property
    def capture_url_base(self) -> str | None:
        if not self.capture_host:
            return None
        scheme = "https" if self.capture_tls_cert else "http"
        host = f"[{self.capture_host}]" if ":" in self.capture_host else self.capture_host
        return f"{scheme}://{host}:{self.capture_port}"

    @property
    def keys_dir(self) -> Path:
        return self.data_dir / "keys"

    @property
    def cache_dir(self) -> Path:
        return self.data_dir / "cache"

    @property
    def backups_dir(self) -> Path:
        return self.data_dir / "backups"

    def ensure_dirs(self) -> None:
        for d in (self.data_dir, self.documents_dir, self.exports_dir, self.keys_dir, self.backups_dir):
            d.mkdir(parents=True, exist_ok=True)


def capture_host_problem(host: str) -> str | None:
    """Why the phone capture listener may not use this address, or None. Only a single private office-network
    address is allowed: never every interface, never loopback, never a public address."""
    import ipaddress

    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return "Give the server's office-network IP address (for example 192.168.1.20), not a name."
    if ip.is_unspecified:
        return "Listening on every network interface is not allowed. Give the office-network address."
    if ip.is_loopback:
        return "A phone cannot reach the loopback address. Give the office-network address."
    if not ip.is_private or ip.is_multicast or ip.is_reserved:
        return "Only a private office-network address is allowed (10.x, 172.16-31.x, 192.168.x or fd00::/8)."
    return None


def config_file_path() -> Path:
    base = os.environ.get("PROGRAMDATA") or str(Path.home())
    return Path(os.environ.get("IP_CONFIG_FILE") or Path(base) / "InvoiceParser" / "config" / "service.env")


def read_config_file(path: Path) -> dict[str, str]:
    """``KEY=value`` lines written by the installer. The file's ACL allows only Administrators and the service
    account, so the database password is not kept in service definitions or the registry."""
    out: dict[str, str] = {}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return out
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if key.startswith("IP_"):
            out[key] = value.strip()
    return out


def settings_from_env() -> Settings:
    env = {**read_config_file(config_file_path()), **os.environ}  # real environment variables win
    kwargs: dict[str, object] = {}
    if env.get("IP_DATA_DIR"):
        kwargs["data_dir"] = Path(env["IP_DATA_DIR"])
    if env.get("IP_DATABASE_URL"):
        kwargs["database_url"] = env["IP_DATABASE_URL"]
    if env.get("IP_PORT"):
        kwargs["port"] = int(env["IP_PORT"])
    if env.get("IP_WORKERS"):
        kwargs["workers"] = max(1, int(env["IP_WORKERS"]))
    if env.get("IP_LICENSE_SERVER_URL"):
        kwargs["license_server_url"] = env["IP_LICENSE_SERVER_URL"]
    if env.get("IP_LICENSE_KEYRING"):
        kwargs["license_keyring_path"] = env["IP_LICENSE_KEYRING"]
    kwargs["license_allow_test_keys"] = env.get("IP_LICENSE_ALLOW_TEST_KEYS") == "1"
    kwargs["license_agent_inprocess"] = env.get("IP_LICENSE_AGENT_INPROCESS") == "1"
    kwargs["allow_unsigned_updates"] = env.get("IP_ALLOW_UNSIGNED_UPDATES") == "1"
    if env.get("IP_APP_VERSION"):
        kwargs["app_version_override"] = env["IP_APP_VERSION"].strip()
    if env.get("IP_RETENTION_DAYS"):
        kwargs["retention_days"] = max(0, int(env["IP_RETENTION_DAYS"]))
    if env.get("IP_RUN_WORKER") == "0":
        kwargs["run_worker"] = False
    if env.get("IP_CAPTURE_HOST"):
        kwargs["capture_host"] = env["IP_CAPTURE_HOST"].strip()
    if env.get("IP_CAPTURE_PORT"):
        kwargs["capture_port"] = int(env["IP_CAPTURE_PORT"])
    if env.get("IP_CAPTURE_TLS_CERT") and env.get("IP_CAPTURE_TLS_KEY"):
        kwargs["capture_tls_cert"] = Path(env["IP_CAPTURE_TLS_CERT"])
        kwargs["capture_tls_key"] = Path(env["IP_CAPTURE_TLS_KEY"])
    if env.get("IP_CAPTURE_IDLE_MINUTES"):
        kwargs["capture_idle_minutes"] = min(60, max(2, int(env["IP_CAPTURE_IDLE_MINUTES"])))
    if env.get("IP_CAPTURE_MAX_MINUTES"):
        kwargs["capture_max_minutes"] = min(240, max(5, int(env["IP_CAPTURE_MAX_MINUTES"])))
    return Settings(**kwargs)  # type: ignore[arg-type]


@cache
def get_settings() -> Settings:
    return settings_from_env()
