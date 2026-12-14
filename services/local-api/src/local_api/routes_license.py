"""Licence status, activation (online through the agent, or offline by importing a licence file) and updates."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import select

from . import __version__, audit
from .db import Session, User, utcnow
from .deps import CanManageSettings, CanView, DbDep, StateDep, api_error, aware
from .routes_auth import Strict, seats_in_use
from .security import Perm

router = APIRouter(prefix="/api")


def license_out(state: StateDep) -> dict[str, Any]:
    st = state.license.status()
    agent = state.license.agent_status()
    return {
        "state": st.state.value,
        "read_only": st.read_only,
        "message": st.message,
        "detail": st.detail,
        "firm_name": st.firm_name,
        "plan": st.plan,
        "seats": st.seats,
        "license_id": st.license_id,
        "valid_until": st.valid_until.isoformat() if st.valid_until else None,
        "grace_until": st.grace_until.isoformat() if st.grace_until else None,
        "installation_id": st.installation_id,
        "server_configured": bool(state.settings.license_server_url) or bool(agent.get("server_configured")),
        "last_refresh_at": agent.get("last_refresh_at"),
        "last_refresh_error": agent.get("last_refresh_error"),
    }


# What staff need to know: whether they can work, and whether payment is due. Licence and installation identifiers,
# seats, plan and the renewal connection are for the Firm Admin.
_STAFF_FIELDS = ("state", "read_only", "message", "valid_until", "grace_until")


@router.get("/license")
def get_license(p: CanView, state: StateDep) -> dict[str, Any]:
    out = license_out(state)
    if p.can(Perm.MANAGE_SETTINGS):
        return out
    return {k: out[k] for k in _STAFF_FIELDS}


class ActivateIn(Strict):
    license_key: str = Field(min_length=10, max_length=64)


@router.post("/license/activate")
def activate(body: ActivateIn, p: CanManageSettings, db: DbDep, state: StateDep) -> dict[str, Any]:
    res = state.license.ask_agent("activate", license_key=body.license_key.strip().upper())
    audit.record(db, "license.activate", user=p.user, details={"ok": bool(res.get("ok"))})
    db.commit()
    if not res.get("ok"):
        raise api_error(409, "activation_failed", str(res.get("error") or "Activation failed."))
    return license_out(state)


class ImportIn(Strict):
    token: str = Field(min_length=20, max_length=65536)


@router.post("/license/import")
def import_license(body: ImportIn, p: CanManageSettings, db: DbDep, state: StateDep) -> dict[str, Any]:
    try:
        state.license.import_token(body.token)
    except ValueError as e:
        raise api_error(422, "invalid_license", f"This licence file cannot be used here: {e}") from e
    audit.record(db, "license.imported", user=p.user)
    db.commit()
    return license_out(state)


@router.post("/license/refresh")
def refresh(p: CanManageSettings, state: StateDep) -> dict[str, Any]:
    res = state.license.ask_agent("refresh")
    if not res.get("ok"):
        raise api_error(409, "refresh_failed", str(res.get("error") or "Renewal check failed."))
    return license_out(state)


def _iso(dt: datetime | None) -> str | None:
    d = aware(dt)
    return d.isoformat() if d else None


@router.get("/license/seats")
def license_seats(p: CanManageSettings, db: DbDep, state: StateDep) -> dict[str, Any]:
    """Who holds a licensed seat now. A seat is taken by anyone with a sign-in used in the last ``idle`` minutes
    (the same rule sign-in enforces); someone signed in but idle longer holds none until they are active again.
    Only names, roles and times: no tokens, addresses or passwords."""
    now = utcnow()
    fresh_after = now - timedelta(minutes=state.settings.session_idle_minutes)
    rows = db.execute(
        select(
            Session.user_id,
            Session.created_at,
            Session.last_seen_at,
            Session.client,
            (Session.last_seen_at > fresh_after).label("fresh"),
        ).where(Session.kind == "session", Session.revoked.is_(False), Session.expires_at > now)
    ).all()
    live: dict[str, list[Any]] = {}
    for r in rows:
        live.setdefault(r.user_id, []).append(r)
    people = []
    for u in db.execute(select(User).where(User.deleted_at.is_(None))).scalars():
        mine = live.get(u.id, [])
        fresh = [r for r in mine if r.fresh]
        seat = "seat" if fresh else "idle" if mine else "out"
        seen = [d for r in mine if (d := aware(r.last_seen_at))]
        began = [d for r in mine if (d := aware(r.created_at))]
        people.append(
            {
                "id": u.id,
                "username": u.username,
                "display_name": u.display_name,
                "role": u.role,
                "active": u.active,
                "seat": seat,
                "last_active_at": _iso(max(seen) if seen else u.last_login_at),
                "signed_in_at": _iso(min(began) if began else None),
                "sign_ins": len(mine),
                "clients": sorted({r.client for r in mine if r.client}),
            }
        )
    return {
        "seats": state.license.status().seats,
        "in_use": seats_in_use(db, state),
        "idle_minutes": state.settings.session_idle_minutes,
        "people": people,
    }


def updates_out(state: StateDep) -> dict[str, Any]:
    agent = state.license.agent_status()
    return {
        "current_version": __version__,
        "update": agent.get("update"),
        "last_check_at": agent.get("last_update_check_at"),
        "last_error": agent.get("last_update_error"),
    }


@router.get("/updates")
def get_updates(p: CanManageSettings, state: StateDep) -> dict[str, Any]:
    return updates_out(state)


@router.post("/updates/check")
def check_updates(p: CanManageSettings, state: StateDep) -> dict[str, Any]:
    res = state.license.ask_agent("check_updates", timeout=600)
    if not res.get("ok"):
        raise api_error(409, "update_check_failed", str(res.get("error") or "Update check failed."))
    return updates_out(state)
