"""Licence status, activation (online through the agent, or offline by importing a licence file) and updates."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import Field

from . import __version__, audit
from .deps import CanManageSettings, CanView, DbDep, StateDep, api_error
from .routes_auth import Strict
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
