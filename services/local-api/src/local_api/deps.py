"""Shared request dependencies: database sessions, authentication and permission checks."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession
from sqlalchemy.orm import sessionmaker

from .config import Settings
from .db import Session, User, utcnow
from .licensing import LicenseGate
from .security import ROLE_PERMS, Perm, Role, SecretBox, token_hash


@dataclass
class AppState:
    settings: Settings
    sessionmaker: sessionmaker[Any]
    box: SecretBox
    license: LicenseGate


def api_error(code: int, error: str, message: str, **extra: Any) -> HTTPException:
    return HTTPException(status_code=code, detail={"code": error, "message": message, **extra})


def aware(dt: datetime | None) -> datetime | None:
    """SQLite returns naive datetimes even for timezone-aware columns; everything stored is UTC."""
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=UTC)


def get_state(request: Request) -> AppState:
    return request.app.state.ip  # type: ignore[no-any-return]


def get_db(request: Request) -> Iterator[DbSession]:
    db = get_state(request).sessionmaker()
    try:
        yield db
    finally:
        db.close()


StateDep = Annotated[AppState, Depends(get_state)]
DbDep = Annotated[DbSession, Depends(get_db)]


@dataclass
class Principal:
    user: User
    session: Session

    @property
    def role(self) -> Role:
        return Role(self.user.role)

    def can(self, perm: Perm) -> bool:
        return perm in ROLE_PERMS[self.role]


def _bearer(request: Request) -> str | None:
    h = request.headers.get("authorization", "")
    if h.lower().startswith("bearer "):
        return h[7:].strip() or None
    return None


def load_session(db: DbSession, settings: Settings, token: str | None, kind: str = "session") -> Session | None:
    if not token:
        return None
    s = db.execute(select(Session).where(Session.token_hash == token_hash(token))).scalar()
    if s is None or s.revoked or s.kind != kind:
        return None
    now = utcnow()
    exp, seen = aware(s.expires_at), aware(s.last_seen_at)
    assert exp is not None and seen is not None
    if now >= exp or (kind == "session" and now - seen > timedelta(minutes=settings.session_idle_minutes)):
        s.revoked = True
        db.commit()
        return None
    if not s.user.active:
        return None
    if kind == "session" and now - seen > timedelta(seconds=60):  # limit writes: refresh at most once a minute
        s.last_seen_at = now
        db.commit()
    return s


_PASSWORD_CHANGE_ALLOWED = {"/api/auth/me", "/api/auth/change-password", "/api/auth/logout"}
# a Firm Admin requires two-step sign-in for this person and it is not set up yet: only setting it up is allowed
_TOTP_SETUP_ALLOWED = _PASSWORD_CHANGE_ALLOWED | {"/api/auth/totp/setup", "/api/auth/totp/enable"}


def current_principal(request: Request, db: DbDep, state: StateDep) -> Principal:
    s = load_session(db, state.settings, _bearer(request))
    if s is None:
        raise api_error(status.HTTP_401_UNAUTHORIZED, "not_authenticated", "Sign in again.")
    if s.user.must_change_password and request.url.path not in _PASSWORD_CHANGE_ALLOWED:
        raise api_error(status.HTTP_403_FORBIDDEN, "password_change_required", "Change your password to continue.")
    if s.user.totp_required and not s.user.totp_enabled and request.url.path not in _TOTP_SETUP_ALLOWED:
        raise api_error(status.HTTP_403_FORBIDDEN, "totp_setup_required", "Set up two-step sign-in to continue.")
    return Principal(s.user, s)


PrincipalDep = Annotated[Principal, Depends(current_principal)]


def require(perm: Perm) -> Callable[[Principal], Principal]:
    def check(p: PrincipalDep) -> Principal:
        if not p.can(perm):
            raise api_error(status.HTTP_403_FORBIDDEN, "forbidden", "Your role does not allow this action.")
        return p

    return check


CanManageUsers = Annotated[Principal, Depends(require(Perm.MANAGE_USERS))]
CanManageCompanies = Annotated[Principal, Depends(require(Perm.MANAGE_COMPANIES))]
CanManageSettings = Annotated[Principal, Depends(require(Perm.MANAGE_SETTINGS))]
CanViewAudit = Annotated[Principal, Depends(require(Perm.VIEW_AUDIT))]
CanUpload = Annotated[Principal, Depends(require(Perm.UPLOAD))]
CanReview = Annotated[Principal, Depends(require(Perm.REVIEW))]
CanApprove = Annotated[Principal, Depends(require(Perm.APPROVE))]
CanExport = Annotated[Principal, Depends(require(Perm.EXPORT))]
CanBackup = Annotated[Principal, Depends(require(Perm.BACKUP))]
CanView = Annotated[Principal, Depends(require(Perm.VIEW))]
