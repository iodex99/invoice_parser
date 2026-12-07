"""Backup and restore of everything the firm owns on this server: the database, stored documents, export packages
and the local encryption key. Backups stay on the firm's own storage; nothing is uploaded anywhere.

* Backup runs while the service is up: SQLite uses the online backup API (a consistent snapshot); PostgreSQL uses
  ``pg_dump`` in custom format.
* Restore runs only while the service is stopped (installer / command line). The archive is checked file by file
  against its manifest before anything is touched, and the current data is moved aside rather than deleted.

Backups contain the key that decrypts TOTP secrets and stored PDF passwords. Keep them on encrypted storage with
access restricted to the firm's administrators (see docs/DEPLOYMENT_SECURITY_CHECKLIST.md).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import zipfile
import zlib
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any

from sqlalchemy.engine import make_url

from . import __version__
from .config import Settings
from .db import make_engine
from .migrate import current

FORMAT = 1
_DIRS = ("documents", "exports", "keys", "license")


class BackupError(RuntimeError):
    pass


@dataclass
class BackupInfo:
    path: Path
    created_at: str
    size_bytes: int
    files: int
    schema_revision: str | None


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def _dump_database(settings: Settings, out: Path) -> str:
    url = settings.db_url
    if url.startswith("sqlite"):
        src_path = make_url(url).database
        assert src_path
        src = sqlite3.connect(src_path)
        dst = sqlite3.connect(out)
        try:
            src.backup(dst)  # consistent snapshot even while workers write
        finally:
            dst.close()
            src.close()
        return "sqlite"
    u = make_url(url)
    pg_dump = shutil.which("pg_dump")
    if not pg_dump:
        raise BackupError("pg_dump was not found. Install the PostgreSQL client tools on this server.")
    env = {**os.environ, "PGPASSWORD": u.password or ""}
    cmd = [
        pg_dump,
        "--format=custom",
        "--no-owner",
        "--file",
        str(out),
        "--host",
        u.host or "127.0.0.1",
        "--port",
        str(u.port or 5432),
        "--username",
        u.username or "",
        u.database or "",
    ]
    res = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=3600, check=False)
    if res.returncode != 0:
        raise BackupError(f"pg_dump failed: {res.stderr.strip()[:500]}")
    return "postgresql"


def create_backup(settings: Settings, *, label: str = "manual") -> BackupInfo:
    settings.backups_dir.mkdir(parents=True, exist_ok=True)
    now = datetime.now(UTC)
    name = f"InvoiceParser-backup-{now:%Y%m%d-%H%M%S}-{label}.zip"
    final = settings.backups_dir / name
    eng = make_engine(settings.db_url)
    try:
        revision = current(eng)
    finally:
        eng.dispose()
    with tempfile.TemporaryDirectory(dir=settings.backups_dir) as tmp:
        db_file = Path(tmp) / "database.dump"
        kind = _dump_database(settings, db_file)
        entries: dict[str, str] = {"database.dump": _sha256(db_file)}
        part = final.with_suffix(".zip.part")
        with zipfile.ZipFile(part, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
            zf.write(db_file, "database.dump")
            for d in _DIRS:
                root = settings.data_dir / d
                if not root.exists():
                    continue
                for f in sorted(root.rglob("*")):
                    transient = f.name.startswith((".upload-", ".")) or f.name.endswith((".part", ".tmp"))
                    if f.is_file() and not transient and f.parent.name not in ("requests", "results"):
                        arc = f"{d}/{f.relative_to(root).as_posix()}"
                        entries[arc] = _sha256(f)
                        zf.write(f, arc)
            manifest = {
                "format": FORMAT,
                "app_version": __version__,
                "created_at": now.isoformat(),
                "database": kind,
                "schema_revision": revision,
                "files": entries,
            }
            zf.writestr("manifest.json", json.dumps(manifest, indent=1))
        os.replace(part, final)
    return BackupInfo(final, now.isoformat(), final.stat().st_size, len(entries), revision)


def list_backups(settings: Settings) -> list[BackupInfo]:
    out = []
    for p in sorted(settings.backups_dir.glob("InvoiceParser-backup-*.zip"), reverse=True):
        try:
            with zipfile.ZipFile(p) as zf:
                m = json.loads(zf.read("manifest.json"))
            out.append(BackupInfo(p, m["created_at"], p.stat().st_size, len(m["files"]), m.get("schema_revision")))
        except (zipfile.BadZipFile, KeyError, json.JSONDecodeError, TypeError, AttributeError, OSError):
            continue  # not one of ours, or damaged: never let it break the list (or the dashboard)
    return out


def prune_backups(settings: Settings, keep: int, label: str = "auto") -> list[Path]:
    """Delete the oldest automatic backups beyond ``keep``. Manual backups are never pruned."""
    autos = sorted(settings.backups_dir.glob(f"InvoiceParser-backup-*-{label}.zip"), reverse=True)
    removed = autos[keep:]
    for p in removed:
        p.unlink(missing_ok=True)
    return removed


def verify_backup(path: Path) -> dict[str, Any]:
    """Check every file in the archive against the manifest. Returns the manifest; raises BackupError otherwise."""
    try:
        zf = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as e:
        raise BackupError(f"Not a readable backup archive: {e}") from e
    with zf:
        try:
            manifest: dict[str, Any] = json.loads(zf.read("manifest.json"))
        except (KeyError, json.JSONDecodeError) as e:
            raise BackupError("The backup has no valid manifest.") from e
        if not isinstance(manifest, dict) or not isinstance(manifest.get("files"), dict):
            raise BackupError("The backup has no valid manifest.")
        if manifest.get("format") != FORMAT or manifest.get("database") not in ("sqlite", "postgresql"):
            raise BackupError("Unsupported backup format.")
        names = set(zf.namelist()) - {"manifest.json"}
        if names != set(manifest["files"]):
            raise BackupError("The backup's contents do not match its manifest.")
        for name, digest in manifest["files"].items():
            p = PurePosixPath(name)
            if p.is_absolute() or ".." in p.parts or "\\" in name or ":" in name:
                raise BackupError(f"Unsafe path in backup: {name}")
            h = hashlib.sha256()
            try:
                with zf.open(name) as f:
                    while chunk := f.read(1 << 20):
                        h.update(chunk)
            except (zipfile.BadZipFile, zlib.error, OSError, EOFError) as e:
                raise BackupError(f"{name} is damaged ({e}).") from e
            if h.hexdigest() != digest:
                raise BackupError(f"{name} is damaged (checksum mismatch).")
    return manifest


def restore_backup(path: Path, settings: Settings, *, known_revisions: set[str] | None = None) -> Path:
    """Restore into ``settings.data_dir``. The service must be stopped. Returns where the previous data was moved."""
    manifest = verify_backup(path)
    if known_revisions is not None and manifest.get("schema_revision") not in known_revisions:
        raise BackupError("This backup was made by a newer version of Invoice Parser. Upgrade first, then restore.")
    data = settings.data_dir
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    aside = data.parent / f"{data.name}.pre-restore-{stamp}"
    staging = data.parent / f"{data.name}.restoring-{stamp}"
    staging.mkdir(parents=True)
    with zipfile.ZipFile(path) as zf:
        for name in manifest["files"]:
            target = (staging / name).resolve()
            if not target.is_relative_to(staging.resolve()):
                raise BackupError(f"Unsafe path in backup: {name}")
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(name) as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)
    dump = staging / "database.dump"
    if manifest["database"] == "sqlite":
        if not settings.db_url.startswith("sqlite"):
            raise BackupError("This is a SQLite backup but the server is configured for PostgreSQL.")
        db_target = Path(make_url(settings.db_url).database or "")
        rel = (
            db_target.resolve().relative_to(data.resolve())
            if db_target.resolve().is_relative_to(data.resolve())
            else None
        )
        if rel is None:
            raise BackupError("The SQLite database must live inside the data folder to be restored.")
        (staging / rel).parent.mkdir(parents=True, exist_ok=True)
        os.replace(dump, staging / rel)
    else:
        u = make_url(settings.db_url)
        pg_restore = shutil.which("pg_restore")
        if not pg_restore or not settings.db_url.startswith("postgresql"):
            raise BackupError("Restoring a PostgreSQL backup needs pg_restore and a PostgreSQL database URL.")
        env = {**os.environ, "PGPASSWORD": u.password or ""}
        cmd = [
            pg_restore,
            "--clean",
            "--if-exists",
            "--no-owner",
            "--single-transaction",
            "--host",
            u.host or "127.0.0.1",
            "--port",
            str(u.port or 5432),
            "--username",
            u.username or "",
            "--dbname",
            u.database or "",
            str(dump),
        ]
        res = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=7200, check=False)
        if res.returncode != 0:
            raise BackupError(f"pg_restore failed: {res.stderr.strip()[:500]}")
        dump.unlink()
    if data.exists():
        os.replace(data, aside)
    os.replace(staging, data)
    old_backups = aside / settings.backups_dir.name
    if settings.backups_dir.parent == data and old_backups.exists():
        os.replace(old_backups, settings.backups_dir)  # keep the backup history with the live data
    # stored paths are absolute: rewrite them if the data folder moved since the backup was made
    _rebase_paths(settings)
    return aside


def _rebase_paths(settings: Settings) -> None:
    from sqlalchemy import select

    from .db import Document, Export, make_sessionmaker

    eng = make_engine(settings.db_url)
    try:
        with make_sessionmaker(eng)() as db:
            for model, sub in ((Document, "documents"), (Export, "exports")):
                rows = db.execute(select(model)).scalars()
                for r in rows:
                    p = Path(r.stored_path if model is Document else r.path)
                    parts = p.parts
                    if sub in parts:
                        new = settings.data_dir.joinpath(*parts[parts.index(sub) :])
                        if str(new) != str(p):
                            if model is Document:
                                r.stored_path = str(new)
                            else:
                                r.path = str(new)
            db.commit()
    finally:
        eng.dispose()


class BackupScheduler:
    """Makes an automatic backup when the newest one is older than ``every_hours``; keeps the last ``keep``."""

    def __init__(self, settings: Settings, every_hours: int, keep: int) -> None:
        import threading

        self.settings, self.every, self.keep = settings, every_hours, keep
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop, name="ip-backup", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(5)

    def _due(self) -> bool:
        autos = sorted(self.settings.backups_dir.glob("InvoiceParser-backup-*-auto.zip"))
        if not autos:
            return True
        age = datetime.now(UTC).timestamp() - autos[-1].stat().st_mtime
        return age > self.every * 3600

    def _loop(self) -> None:
        import logging

        log = logging.getLogger(__name__)
        while not self._stop.wait(600):
            try:
                if self._due():
                    info = create_backup(self.settings, label="auto")
                    prune_backups(self.settings, self.keep)
                    log.info("automatic backup written: %s", info.path.name)
            except Exception:
                log.exception("automatic backup failed")


def main(argv: list[str] | None = None) -> int:
    import argparse

    from .config import get_settings
    from .migrate import known_revisions

    ap = argparse.ArgumentParser(prog="invoice-parser-backup", description="Back up or restore Invoice Parser data.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("create")
    c.add_argument("--label", default="manual", choices=["manual", "pre-upgrade", "auto"])
    v = sub.add_parser("verify")
    v.add_argument("archive", type=Path)
    r = sub.add_parser("restore", help="restore (stop the Invoice Parser service first)")
    r.add_argument("archive", type=Path)
    args = ap.parse_args(argv)
    settings = get_settings()
    try:
        if args.cmd == "create":
            info = create_backup(settings, label=args.label)
            print(f"Backup written: {info.path} ({info.files} files)")
        elif args.cmd == "verify":
            m = verify_backup(args.archive)
            print(f"OK: {len(m['files'])} files, made {m['created_at']} by version {m['app_version']}")
        else:
            aside = restore_backup(args.archive, settings, known_revisions=known_revisions())
            print(f"Restored. The previous data was kept in {aside}")
    except BackupError as e:
        print(f"Error: {e}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
