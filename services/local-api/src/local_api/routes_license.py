"""Licence status, activation (online through the agent, or offline by importing a licence file) and updates."""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import select

from . import audit, updater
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
        "updates_until": st.updates_until.isoformat() if st.updates_until else None,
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


_UPDATE_FIELDS = (
    "version",
    "notes",
    "released_at",
    "min_supported_version",
    "rollback_to",
    "newer",
    "must_update",
    "updates_until",
    "file",
    "size",
    "sha256",
    "sha256_verified",
    "authenticode",
)
# A request the task has not finished within this time no longer blocks a new one (the task may have been stopped).
_APPLY_STALE = timedelta(hours=2)


def _update_info(agent: dict[str, Any]) -> dict[str, Any] | None:
    """The agent's last update check, as the app needs it. The full server path stays out; the file name is enough."""
    raw = agent.get("update")
    if not isinstance(raw, dict):
        return None
    out = {k: raw.get(k) for k in _UPDATE_FIELDS}
    out["included"] = raw.get("included", True) is not False  # agents before 0.2.0 did not check entitlement
    out["downloaded"] = bool(raw.get("sha256_verified") is True and raw.get("file"))
    return out


def _signature_refusal(upd: dict[str, Any], allow_unsigned: bool) -> dict[str, str] | None:
    """Why the update task would refuse this installer's publisher signature, or None if it would accept it.
    'not_checked' (a non-Windows server) and a missing result are left to the task, which checks again."""
    auth = upd.get("authenticode")
    if auth in (None, "valid", "not_checked") or (auth == "unsigned" and allow_unsigned):
        return None
    if auth == "unsigned":
        return {
            "code": "update_unsigned",
            "message": "The installer is not signed by Off Manual, so it will not be installed. Ask Off Manual.",
        }
    return {
        "code": "update_signature_invalid",
        "message": "The installer's signature is not valid, so it will not be installed. Ask Off Manual.",
    }


def updates_out(state: StateDep) -> dict[str, Any]:
    agent = state.license.agent_status()
    s = state.settings
    required = agent.get("update_required")
    upd = agent.get("update")
    return {
        "current_version": s.app_version,
        "update": _update_info(agent),
        "install_blocked": _signature_refusal(upd, s.allow_unsigned_updates) if isinstance(upd, dict) else None,
        "update_required": required if isinstance(required, dict) else None,
        "last_check_at": agent.get("last_update_check_at"),
        "last_error": agent.get("last_update_error"),
        "apply": updater.read_result(s.update_dir),
        "apply_request": updater.read_request(s.update_dir),
    }


@router.get("/updates")
def get_updates(p: CanManageSettings, state: StateDep) -> dict[str, Any]:
    return updates_out(state)


class InstallUpdateIn(Strict):
    version: str = Field(min_length=1, max_length=32, pattern=r"^[0-9A-Za-z][0-9A-Za-z.+-]*$")


def _apply_running(update_dir: Path) -> bool:
    res, req = updater.read_result(update_dir), updater.read_request(update_dir)
    if not res or res.get("status") != "running":
        return False
    try:
        asked = datetime.fromisoformat(str((req or {}).get("requested_at") or ""))
    except ValueError:
        return False
    return datetime.now(UTC) - (asked if asked.tzinfo else asked.replace(tzinfo=UTC)) < _APPLY_STALE


@router.post("/updates/install", status_code=202)
def install_update(body: InstallUpdateIn, p: CanManageSettings, db: DbDep, state: StateDep) -> dict[str, Any]:
    """Start installing the update the license agent downloaded and verified. The server's services restart and the
    installer takes a backup first. Only a release the licence includes, and only the exact verified file."""
    s = state.settings
    upd = state.license.agent_status().get("update")
    upd = upd if isinstance(upd, dict) else {}
    if upd.get("version") != body.version:
        raise api_error(
            409, "update_not_ready", f"Version {body.version} is not the update this server found. Check for updates."
        )
    if not upd.get("newer"):
        raise api_error(409, "update_not_ready", f"This server already runs version {s.app_version} or newer.")
    if upd.get("included") is False:
        raise api_error(
            409,
            "update_not_included",
            "This update is not included in your licence: ask Off Manual to renew updates.",
            updates_until=upd.get("updates_until"),
        )
    file, sha256, size = upd.get("file"), upd.get("sha256"), upd.get("size")
    verified = (
        upd.get("sha256_verified") is True
        and isinstance(file, str)
        and file not in ("", ".", "..")
        and Path(file).name == file
        and "\\" not in file
        and isinstance(sha256, str)
        and re.fullmatch(r"[0-9a-f]{64}", sha256) is not None
        and isinstance(size, int)
        and size > 0
    )
    if not verified:
        raise api_error(
            409, "update_not_ready", "The update has not been downloaded and verified yet. Check for updates."
        )
    assert isinstance(file, str) and isinstance(sha256, str) and isinstance(size, int)
    refusal = _signature_refusal(upd, s.allow_unsigned_updates)
    if refusal is not None:
        raise api_error(409, refusal["code"], refusal["message"])
    path = s.updates_dir / file
    if not path.is_file() or path.stat().st_size != size:
        raise api_error(
            409, "update_not_ready", "The downloaded update is missing or has changed. Check for updates again."
        )
    if _apply_running(s.update_dir):
        raise api_error(409, "update_in_progress", "An update is being installed. Wait for it to finish.")
    updater.write_request(s.update_dir, version=body.version, file=file, sha256=sha256, size=size)
    try:
        state.license.run_update_task()
    except updater.UpdaterUnavailable as e:
        updater.withdraw_request(s.update_dir)  # nothing may pick up a request that was not started
        audit.record(db, "update.install_requested", user=p.user, details={"version": body.version, "ok": False})
        db.commit()
        raise api_error(
            409, "updater_unavailable", f"{e} Run the downloaded installer by hand: {path}", file=str(path)
        ) from e
    audit.record(db, "update.install_requested", user=p.user, details={"version": body.version, "ok": True})
    db.commit()
    return updates_out(state)


@router.post("/updates/check")
def check_updates(p: CanManageSettings, state: StateDep) -> dict[str, Any]:
    res = state.license.ask_agent("check_updates", timeout=600)
    if not res.get("ok"):
        raise api_error(409, "update_check_failed", str(res.get("error") or "Update check failed."))
    return updates_out(state)
