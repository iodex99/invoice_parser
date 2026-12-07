"""Deleting documents and export packages, by hand or by a retention policy.

Deleting a document removes its database record (extraction, classification, review history fields), its job, its
cached page images and, when no other document uses it, the stored file. The audit trail keeps a record that the
deletion happened (who, when, which id, why) but none of the document's contents.

Backups taken before a deletion still contain the document until they are pruned (14 automatic backups by default).
Export packages already handed to Tally or copied elsewhere are outside the app's reach; deleting an export
package removes the server's copy.
"""

from __future__ import annotations

import logging
import threading
from datetime import timedelta
from pathlib import Path

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session as DbSession
from sqlalchemy.orm import sessionmaker

from . import audit
from .config import Settings
from .db import Document, Export, LearningRule, User, utcnow

log = logging.getLogger(__name__)

# A document being processed is deleted only after its job finishes (the worker holds the file open).
NOT_DELETABLE = {"processing"}
RETENTION_STATUSES = ("exported", "rejected", "duplicate", "excluded")


class DeletionError(Exception):
    pass


def _unlink_inside(path: Path, root: Path) -> bool:
    try:
        p, r = path.resolve(), root.resolve()
    except OSError:
        return False
    if not p.is_relative_to(r) or not p.is_file():
        return False
    p.unlink()
    return True


def delete_document(
    db: DbSession, settings: Settings, d: Document, *, user: User | None, reason: str, action: str
) -> dict[str, int]:
    """Delete one document. The caller commits. Returns what was removed (counts only)."""
    if d.status in NOT_DELETABLE:
        raise DeletionError("This document is being processed. Try again when processing finishes.")
    doc_id, path, sha = d.id, Path(d.stored_path), d.sha256
    shared_file = db.execute(
        select(func.count()).select_from(Document).where(Document.stored_path == d.stored_path, Document.id != d.id)
    ).scalar_one()
    shared_sha = db.execute(
        select(func.count()).select_from(Document).where(Document.sha256 == sha, Document.id != d.id)
    ).scalar_one()
    # other documents marked as its duplicate no longer point at a missing record
    db.execute(
        update(Document)
        .where(Document.duplicate_of == doc_id)
        .values(duplicate_of=None, version=Document.version + 1)
        .execution_options(synchronize_session=False)
    )
    # rules learned from it stay (they hold the reviewer's correction, not the document), minus the back-reference
    for rule in db.execute(select(LearningRule).where(LearningRule.company_id == d.company_id)).scalars():
        if rule.payload.get("learned_from_document") == doc_id:
            rule.payload = {**rule.payload, "learned_from_document": None}
    status_before = d.status
    db.delete(d)
    db.flush()
    removed = {"file": 0, "cached_pages": 0}
    if not shared_file and _unlink_inside(path, settings.documents_dir):
        removed["file"] = 1
    if not shared_sha:
        pages = settings.cache_dir / "pages" / sha[:2]
        if pages.is_dir():
            for f in pages.glob(f"{sha}-*.png"):
                removed["cached_pages"] += int(_unlink_inside(f, settings.cache_dir))
    audit.record(
        db,
        action,
        user=user,
        entity="document",
        entity_id=doc_id,
        details={"status": status_before, "reason": reason, **removed},
    )
    return removed


def delete_export(db: DbSession, settings: Settings, e: Export, *, user: User | None, reason: str, action: str) -> bool:
    """Delete an export package (the server's copy). Documents in it stay exported. The caller commits."""
    removed = _unlink_inside(Path(e.path), settings.exports_dir)
    export_id = e.id
    db.delete(e)
    db.flush()
    audit.record(
        db,
        action,
        user=user,
        entity="export",
        entity_id=export_id,
        details={"reason": reason, "file": int(removed)},
    )
    return removed


def apply_retention(db: DbSession, settings: Settings, days: int) -> dict[str, int]:
    """Delete finished documents and export packages older than ``days`` (by last change). Commits per item."""
    if days <= 0:
        return {"documents": 0, "exports": 0}
    cutoff = utcnow() - timedelta(days=days)
    reason = f"Retention policy: {days} days"
    n_docs = n_exports = 0
    doc_ids = list(
        db.execute(
            select(Document.id).where(Document.status.in_(RETENTION_STATUSES), Document.updated_at < cutoff)
        ).scalars()
    )
    for doc_id in doc_ids:
        d = db.get(Document, doc_id)
        if d is None:
            continue
        try:
            delete_document(db, settings, d, user=None, reason=reason, action="retention.document_deleted")
            db.commit()
            n_docs += 1
        except Exception:
            db.rollback()
            log.exception("retention: could not delete a document")
    export_ids = list(db.execute(select(Export.id).where(Export.created_at < cutoff)).scalars())
    for export_id in export_ids:
        e = db.get(Export, export_id)
        if e is None:
            continue
        try:
            delete_export(db, settings, e, user=None, reason=reason, action="retention.export_deleted")
            db.commit()
            n_exports += 1
        except Exception:
            db.rollback()
            log.exception("retention: could not delete an export package")
    if n_docs or n_exports:
        log.info("retention: deleted %d documents and %d export packages", n_docs, n_exports)
    return {"documents": n_docs, "exports": n_exports}


class RetentionScheduler:
    """Applies the retention policy shortly after start and then every 6 hours."""

    def __init__(self, settings: Settings, maker: sessionmaker[DbSession]) -> None:
        self.settings, self.maker = settings, maker
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop, name="ip-retention", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(5)

    def _loop(self) -> None:
        wait = 300.0
        while not self._stop.wait(wait):
            wait = 6 * 3600.0
            try:
                with self.maker() as db:
                    apply_retention(db, self.settings, self.settings.retention_days)
            except Exception:
                log.exception("retention run failed")
