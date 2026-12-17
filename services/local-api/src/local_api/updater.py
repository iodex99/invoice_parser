"""Hand-over to the installer's update task (``\\InvoiceParser\\ApplyUpdate``, runs as SYSTEM).

The local API never runs an installer itself and never downloads anything. A Firm Admin's *Install update* writes
``<data>/update/apply-request.json`` naming the file the license agent already downloaded and verified, then starts
the scheduled task with ``schtasks.exe`` (a local process; no network). The task checks the file again, takes a
backup, installs and reports in ``<data>/update/apply-result.json``. See docs/LICENSING_PROTOCOL.md.
"""

from __future__ import annotations

import json
import os
import platform
import secrets
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

TASK_NAME = r"\InvoiceParser\ApplyUpdate"
REQUEST_FILE = "apply-request.json"
RESULT_FILE = "apply-result.json"


class UpdaterUnavailable(RuntimeError):
    """The update task cannot be started on this server."""


def _schtasks() -> str:
    # the system copy, not whatever a PATH entry might shadow it with
    root = os.environ.get("SYSTEMROOT") or r"C:\Windows"
    return str(Path(root) / "System32" / "schtasks.exe")


def run_apply_task() -> None:
    """Start the scheduled task. Raises UpdaterUnavailable when it cannot be started."""
    if platform.system() != "Windows":
        raise UpdaterUnavailable("Automatic installation needs the Windows update task.")
    try:
        res = subprocess.run(
            [_schtasks(), "/Run", "/TN", TASK_NAME], capture_output=True, text=True, timeout=30, check=False
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        raise UpdaterUnavailable(
            f"The server's update task could not be started ({type(e).__name__}). {_RESTORE}"
        ) from e
    if res.returncode != 0:
        why = (res.stderr or res.stdout or "").strip().splitlines()
        detail = why[0][:200] if why else f"exit code {res.returncode}"
        raise UpdaterUnavailable(f"The server's update task could not be started ({detail}). {_RESTORE}")


# Windows words schtasks errors in the server's language, so the cause is shown as reported, with what fixes it.
_RESTORE = "The Invoice Parser setup file creates this task; running it again on the server restores it."


def _read(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def read_result(update_dir: Path) -> dict[str, Any] | None:
    """What the task last reported, as it wrote it (only the contract's fields are passed on)."""
    data = _read(update_dir / RESULT_FILE)
    if data is None:
        return None
    out = {k: data.get(k) for k in ("version", "status", "message", "finished_at")}
    step = data.get("step")
    # only the steps the task reports; anything else is not shown
    out["step"] = step if step in ("checking", "installing") else None
    return out


def read_request(update_dir: Path) -> dict[str, Any] | None:
    data = _read(update_dir / REQUEST_FILE)
    if data is None:
        return None
    return {k: data.get(k) for k in ("version", "file", "sha256", "size", "requested_at")}


def write_request(update_dir: Path, *, version: str, file: str, sha256: str, size: int) -> dict[str, Any]:
    """Write the request atomically (temp file + replace), so the task never reads half a file."""
    update_dir.mkdir(parents=True, exist_ok=True)
    req = {
        "version": version,
        "file": file,
        "sha256": sha256.lower(),
        "size": size,
        "requested_at": datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }
    path = update_dir / REQUEST_FILE
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    tmp.write_text(json.dumps(req), encoding="utf-8")
    os.replace(tmp, path)
    return req


def withdraw_request(update_dir: Path) -> None:
    (update_dir / REQUEST_FILE).unlink(missing_ok=True)
