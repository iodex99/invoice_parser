"""Hash-chained, append-only audit log."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession

from .db import AuditLog, User, utcnow

GENESIS = "0" * 64
# keys that must never be written to the audit log even if a caller passes them by mistake
_FORBIDDEN_KEYS = {"password", "new_password", "current_password", "token", "totp", "code", "secret", "recovery_code"}


def _digest(
    prev: str,
    ts: datetime,
    user_id: str | None,
    action: str,
    entity: str | None,
    entity_id: str | None,
    details: dict[str, Any],
) -> str:
    payload = json.dumps(
        [prev, ts.isoformat(timespec="microseconds"), user_id, action, entity, entity_id, details],
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(payload.encode()).hexdigest()


def record(
    db: DbSession,
    action: str,
    *,
    user: User | None = None,
    entity: str | None = None,
    entity_id: str | None = None,
    details: dict[str, Any] | None = None,
) -> AuditLog:
    clean = {k: v for k, v in (details or {}).items() if k.lower() not in _FORBIDDEN_KEYS}
    last = db.execute(select(AuditLog.hash).order_by(AuditLog.id.desc()).limit(1)).scalar()
    prev = last or GENESIS
    ts = utcnow().replace(tzinfo=None)  # stored naive-UTC so SQLite and PostgreSQL hash identically
    row = AuditLog(
        ts=ts,
        user_id=user.id if user else None,
        username=user.username if user else None,
        action=action,
        entity=entity,
        entity_id=entity_id,
        details=clean,
        prev_hash=prev,
        hash=_digest(prev, ts, user.id if user else None, action, entity, entity_id, clean),
    )
    db.add(row)
    db.flush()
    return row


def verify_chain(db: DbSession) -> tuple[bool, int | None]:
    """Return (ok, id of the first broken row)."""
    prev = GENESIS
    for row in db.execute(select(AuditLog).order_by(AuditLog.id)).scalars():
        ts = row.ts.replace(tzinfo=None)
        expected = _digest(prev, ts, row.user_id, row.action, row.entity, row.entity_id, row.details)
        if row.prev_hash != prev or row.hash != expected:
            return False, row.id
        prev = row.hash
    return True, None
