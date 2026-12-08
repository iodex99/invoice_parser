"""Desktop side of phone capture: make a QR code, watch what arrives, close it. See capture.py."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from fastapi import APIRouter, status
from pydantic import Field
from sqlalchemy import select

from . import audit
from .capture import IST, close_session, ends_at, expire_if_due, pending_pages, start_session, sweep
from .config import capture_host_problem
from .db import Batch, CaptureSession, Company, Document
from .deps import CanUpload, DbDep, Principal, StateDep, api_error, aware
from .routes_auth import Strict
from .security import Role, qr_png_data_url

router = APIRouter(prefix="/api")


class CaptureIn(Strict):
    company_id: str = Field(min_length=1, max_length=32)
    batch_id: str | None = Field(default=None, min_length=1, max_length=32)


def _iso(dt: datetime | None) -> str | None:
    d = aware(dt)
    return d.isoformat() if d else None


def _session_out(db: DbDep, s: CaptureSession) -> dict[str, Any]:
    docs = db.execute(
        select(Document).where(Document.capture_session_id == s.id).order_by(Document.created_at)
    ).scalars()
    pending = pending_pages(db, s) if s.status == "open" else []
    return {
        "id": s.id,
        "status": s.status,
        "closed_reason": s.closed_reason,
        "company_id": s.company_id,
        "batch_id": s.batch_id,
        "created_at": _iso(s.created_at),
        "ends_at": _iso(ends_at(s)) if s.status == "open" else None,
        "phone_connected": s.device_ip is not None,
        "pending_pages": len(pending),
        "pending_problems": sorted({p["code"] for pg in pending for p in pg.problems if p["severity"] == "retake"}),
        "invoices": [
            {
                "id": d.id,
                "name": d.original_name,
                "status": d.status,
                "created_at": _iso(d.created_at),
            }
            for d in docs
        ],
    }


def _own(db: DbDep, p: Principal, session_id: str) -> CaptureSession:
    s = db.get(CaptureSession, session_id)
    # someone else's session is reported as missing, not forbidden: its existence is not their business
    if s is None or (s.user_id != p.user.id and p.role != Role.FIRM_ADMIN):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "No such capture session.")
    return s


@router.get("/capture/config")
def capture_config(p: CanUpload, state: StateDep) -> dict[str, Any]:
    st = state.settings
    problem = capture_host_problem(st.capture_host) if st.capture_host else None
    return {
        "enabled": bool(st.capture_host) and problem is None,
        "problem": problem,
        "encrypted_transport": st.capture_tls_cert is not None,
        "idle_minutes": st.capture_idle_minutes,
        "max_minutes": st.capture_max_minutes,
        "max_pages": st.capture_max_pages,
    }


@router.post("/capture-sessions", status_code=201)
def create_capture_session(body: CaptureIn, p: CanUpload, db: DbDep, state: StateDep) -> dict[str, Any]:
    st = state.settings
    if not st.capture_host or capture_host_problem(st.capture_host):
        raise api_error(
            status.HTTP_409_CONFLICT,
            "capture_disabled",
            "Phone capture is not set up on this server. An administrator can turn it on (see Help).",
        )
    company = db.get(Company, body.company_id)
    if company is None or company.archived:
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "No such company.")
    if body.batch_id:
        batch = db.get(Batch, body.batch_id)
        if batch is None or batch.company_id != company.id:
            raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "No such batch.")
        if batch.status in ("cancelled", "done"):
            raise api_error(status.HTTP_409_CONFLICT, "batch_closed", "This batch is closed. Start a new batch.")
    else:
        stamp = datetime.now(IST).strftime("%d-%m-%Y %H:%M")
        batch = Batch(company_id=company.id, name=f"Phone photos {stamp}", created_by=p.user.id)
        db.add(batch)
        db.flush()
        audit.record(
            db, "batch.created", user=p.user, entity="batch", entity_id=batch.id, details={"company_id": company.id}
        )
    sweep(db, st)
    started = start_session(db, st, state.box, p.user, company, batch)
    db.commit()
    out = _session_out(db, started.session)
    # The address holds the session's secrets. It is returned once, here, for the QR code, and never stored.
    out["url"] = started.url
    out["qr"] = qr_png_data_url(started.url, module_px=8)
    return out


@router.get("/capture-sessions/{session_id}")
def get_capture_session(session_id: str, p: CanUpload, db: DbDep, state: StateDep) -> dict[str, Any]:
    s = _own(db, p, session_id)
    if s.status == "open" and expire_if_due(db, state.settings, s):
        db.commit()
    return _session_out(db, s)


@router.post("/capture-sessions/{session_id}/close")
def close_capture_session(session_id: str, p: CanUpload, db: DbDep, state: StateDep) -> dict[str, Any]:
    s = _own(db, p, session_id)
    if s.status == "open":
        close_session(db, state.settings, s, p.user, "closed_on_computer")
        db.commit()
    return _session_out(db, s)
