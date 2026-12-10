"""First-run setup, sign-in (password + optional TOTP), sessions and password changes."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from fastapi import APIRouter, Request, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session as DbSession

from . import audit
from .db import Session, User, utcnow
from .deps import AppState, DbDep, PrincipalDep, StateDep, api_error, aware, load_session
from .security import (
    ROLE_PERMS,
    Role,
    burn_time,
    hash_password,
    needs_rehash,
    new_recovery_codes,
    new_token,
    new_totp_secret,
    password_problems,
    qr_png_data_url,
    session_expiry,
    token_hash,
    totp_step,
    totp_uri,
    use_recovery_code,
    verify_password,
)

router = APIRouter(prefix="/api")

USERNAME_PATTERN = r"^[a-z0-9][a-z0-9._-]{2,63}$"
MFA_WINDOW = timedelta(minutes=5)


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


def user_out(u: User) -> dict[str, Any]:
    return {
        "id": u.id,
        "username": u.username,
        "display_name": u.display_name,
        "role": u.role,
        "active": u.active,
        "totp_enabled": u.totp_enabled,
        "totp_required": u.totp_required,
        "totp_setup_required": u.totp_required and not u.totp_enabled,
        "must_change_password": u.must_change_password,
        "permissions": sorted(p.value for p in ROLE_PERMS[Role(u.role)]),
        "last_login_at": u.last_login_at.isoformat() if u.last_login_at else None,
        "recovery_codes_left": len(u.recovery_codes or []) if u.totp_enabled else None,
    }


def _check_password(password: str, username: str) -> None:
    problems = password_problems(password, username)
    if problems:
        raise api_error(422, "weak_password", " ".join(problems))


def _client(request: Request) -> str:
    return (request.headers.get("x-client-name") or "")[:128] or "unknown"


def _seats_in_use(db: DbDep, state: StateDep, excluding_user: str | None = None) -> int:
    now = utcnow()
    idle_cutoff = now - timedelta(minutes=state.settings.session_idle_minutes)
    q = select(func.count(func.distinct(Session.user_id))).where(
        Session.kind == "session",
        Session.revoked.is_(False),
        Session.expires_at > now,
        Session.last_seen_at > idle_cutoff,
    )
    if excluding_user:
        q = q.where(Session.user_id != excluding_user)
    return int(db.execute(q).scalar() or 0)


def _check_seats(db: DbDep, state: StateDep, user: User) -> None:
    seats = state.license.status().seats
    if seats is not None and _seats_in_use(db, state, excluding_user=user.id) >= seats:
        raise api_error(
            status.HTTP_403_FORBIDDEN,
            "seats_exhausted",
            f"All {seats} licensed seats are in use. Ask a colleague to sign out, or add seats.",
        )


def _start_session(db: DbDep, state: StateDep, user: User, request: Request, kind: str = "session") -> str:
    if kind == "session":
        _check_seats(db, state, user)
    token = new_token()
    now = utcnow()
    expires = now + MFA_WINDOW if kind == "mfa" else session_expiry(now, state.settings.session_absolute_hours)
    db.add(
        Session(
            token_hash=token_hash(token),
            user_id=user.id,
            kind=kind,
            expires_at=expires,
            last_seen_at=now,
            client=_client(request),
        )
    )
    if kind == "session":
        db.flush()
        state.license.record_seats(_seats_in_use(db, state))
    return token


# ------------------------------------------------------------------------------------------ first run
class SetupIn(Strict):
    username: str = Field(pattern=USERNAME_PATTERN)
    display_name: str = Field(min_length=1, max_length=128)
    password: str = Field(max_length=256)


@router.post("/setup", status_code=201)
def setup(body: SetupIn, db: DbDep, state: StateDep, request: Request) -> dict[str, Any]:
    """Create the first Firm Admin. Only possible while no user exists."""
    if db.execute(select(func.count(User.id))).scalar():
        raise api_error(status.HTTP_409_CONFLICT, "already_set_up", "This installation already has users.")
    _check_password(body.password, body.username)
    u = User(
        username=body.username,
        display_name=body.display_name,
        role=Role.FIRM_ADMIN.value,
        password_hash=hash_password(body.password),
    )
    db.add(u)
    db.flush()
    audit.record(db, "setup.first_admin", user=u, entity="user", entity_id=u.id)
    token = _start_session(db, state, u, request)
    u.last_login_at = utcnow()
    db.commit()
    return {"token": token, "user": user_out(u)}


# ------------------------------------------------------------------------------------------ sign in
def _refuse_if_locked(u: User, now: datetime) -> None:
    locked = aware(u.locked_until)
    if locked and locked > now:
        burn_time()
        minutes = max(1, int((locked - now).total_seconds() // 60) + 1)
        raise api_error(
            status.HTTP_423_LOCKED,
            "account_locked",
            f"Too many failed attempts. Try again in {minutes} minutes or ask a Firm Admin.",
        )


class LoginIn(Strict):
    username: str = Field(max_length=64)
    password: str = Field(max_length=256)


@router.post("/auth/login")
def login(body: LoginIn, db: DbDep, state: StateDep, request: Request) -> dict[str, Any]:
    cfg = state.settings
    generic = api_error(status.HTTP_401_UNAUTHORIZED, "invalid_credentials", "Wrong username or password.")
    u = db.execute(select(User).where(User.username == body.username.strip().lower())).scalar()
    if u is None:
        burn_time()  # same cost as a real check: no username discovery by timing
        raise generic
    now = utcnow()
    _refuse_if_locked(u, now)
    if not verify_password(u.password_hash, body.password) or not u.active:
        if u.active:
            u.failed_attempts += 1
            if u.failed_attempts >= cfg.lockout_attempts:
                u.locked_until = now + timedelta(minutes=cfg.lockout_minutes)
                u.failed_attempts = 0
                audit.record(db, "auth.locked", user=u, entity="user", entity_id=u.id)
            audit.record(db, "auth.login_failed", user=u, entity="user", entity_id=u.id)
        db.commit()
        raise generic
    u.locked_until = None
    if needs_rehash(u.password_hash):
        u.password_hash = hash_password(body.password)
    if u.totp_enabled:
        # Failed attempts are cleared only after the second factor: otherwise someone who knows the password
        # could sign in again and again and guess codes without ever being locked out.
        token = _start_session(db, state, u, request, kind="mfa")
        db.commit()
        return {"mfa_required": True, "mfa_token": token}
    u.failed_attempts = 0
    token = _start_session(db, state, u, request)
    u.last_login_at = now
    audit.record(db, "auth.login", user=u, entity="user", entity_id=u.id)
    db.commit()
    return {"mfa_required": False, "token": token, "user": user_out(u)}


class MfaIn(Strict):
    mfa_token: str = Field(max_length=128)
    code: str = Field(max_length=32)


@router.post("/auth/mfa")
def login_mfa(body: MfaIn, db: DbDep, state: StateDep, request: Request) -> dict[str, Any]:
    s = load_session(db, state.settings, body.mfa_token, kind="mfa")
    if s is None:
        raise api_error(status.HTTP_401_UNAUTHORIZED, "mfa_expired", "Sign in again.")
    u = s.user
    _refuse_if_locked(u, utcnow())  # a sign-in started before the lockout does not get around it
    secret = state.box.open(u.totp_secret_enc) if u.totp_secret_enc else None
    step = totp_step(secret, body.code, after=u.totp_last_step) if secret else None
    ok = step is not None
    if ok:
        u.totp_last_step = step
    used_recovery = False
    if not ok:
        remaining = use_recovery_code(list(u.recovery_codes or []), body.code)
        if remaining is not None:
            u.recovery_codes = remaining
            ok = used_recovery = True
    if not ok:
        u.failed_attempts += 1
        if u.failed_attempts >= state.settings.lockout_attempts:
            u.locked_until = utcnow() + timedelta(minutes=state.settings.lockout_minutes)
            u.failed_attempts = 0
            s.revoked = True
            audit.record(db, "auth.locked", user=u, entity="user", entity_id=u.id)
        audit.record(db, "auth.mfa_failed", user=u, entity="user", entity_id=u.id)
        db.commit()
        raise api_error(status.HTTP_401_UNAUTHORIZED, "invalid_code", "That code is not valid.")
    s.revoked = True
    u.failed_attempts = 0
    token = _start_session(db, state, u, request)
    u.last_login_at = utcnow()
    audit.record(
        db,
        "auth.login",
        user=u,
        entity="user",
        entity_id=u.id,
        details={"second_factor": "recovery_code" if used_recovery else "totp"},
    )
    db.commit()
    return {"token": token, "user": user_out(u)}


@router.post("/auth/logout", status_code=204)
def logout(p: PrincipalDep, db: DbDep) -> None:
    p.session.revoked = True
    audit.record(db, "auth.logout", user=p.user, entity="user", entity_id=p.user.id)
    db.commit()


@router.get("/auth/me")
def me(p: PrincipalDep) -> dict[str, Any]:
    return user_out(p.user)


class ChangePasswordIn(Strict):
    current_password: str = Field(max_length=256)
    new_password: str = Field(max_length=256)


@router.post("/auth/change-password", status_code=204)
def change_password(body: ChangePasswordIn, p: PrincipalDep, db: DbDep) -> None:
    u = p.user
    if not verify_password(u.password_hash, body.current_password):
        raise api_error(status.HTTP_403_FORBIDDEN, "invalid_credentials", "The current password is wrong.")
    if body.new_password == body.current_password:
        raise api_error(422, "weak_password", "Choose a different password.")
    _check_password(body.new_password, u.username)
    u.password_hash = hash_password(body.new_password)
    u.must_change_password = False
    # sign out every other session of this user
    db.execute(update(Session).where(Session.user_id == u.id, Session.id != p.session.id).values(revoked=True))
    audit.record(db, "auth.password_changed", user=u, entity="user", entity_id=u.id)
    db.commit()


# ------------------------------------------------------------------------------------------ TOTP
def confirm_totp(db: DbSession, state: AppState, u: User, code: str) -> bool:
    """Check a fresh code from the signed-in user's authenticator app, for an action that asks for it again.

    Recovery codes are not accepted here: they are kept for signing in after losing the phone. A wrong code counts
    towards the same lockout as signing in; at the limit the account is locked and every session signed out."""
    secret = state.box.open(u.totp_secret_enc) if u.totp_secret_enc and u.totp_enabled else None
    step = totp_step(secret, code, after=u.totp_last_step) if secret else None
    if step is not None:
        u.totp_last_step = step
        u.failed_attempts = 0
        return True
    u.failed_attempts += 1
    if u.failed_attempts >= state.settings.lockout_attempts:
        u.locked_until = utcnow() + timedelta(minutes=state.settings.lockout_minutes)
        u.failed_attempts = 0
        db.execute(update(Session).where(Session.user_id == u.id).values(revoked=True))
        audit.record(db, "auth.locked", user=u, entity="user", entity_id=u.id)
    audit.record(db, "auth.mfa_failed", user=u, entity="user", entity_id=u.id)
    return False


@router.post("/auth/totp/setup")
def totp_setup(p: PrincipalDep, db: DbDep, state: StateDep) -> dict[str, Any]:
    """Start enrolment: a new secret is stored (sealed) but not enabled until a code from it is confirmed."""
    if p.user.totp_enabled:
        raise api_error(status.HTTP_409_CONFLICT, "totp_enabled", "Two-step sign-in is already on.")
    secret = new_totp_secret()
    p.user.totp_secret_enc, p.user.totp_last_step = state.box.seal(secret), None
    db.commit()
    uri = totp_uri(secret, p.user.username)
    return {"secret": secret, "uri": uri, "qr_png": qr_png_data_url(uri)}


class CodeIn(Strict):
    code: str = Field(max_length=32)


@router.post("/auth/totp/enable")
def totp_enable(body: CodeIn, p: PrincipalDep, db: DbDep, state: StateDep) -> dict[str, Any]:
    u = p.user
    secret = state.box.open(u.totp_secret_enc) if u.totp_secret_enc else None
    if u.totp_enabled or not secret:
        raise api_error(status.HTTP_409_CONFLICT, "totp_not_pending", "Start two-step sign-in setup first.")
    step = totp_step(secret, body.code, after=u.totp_last_step)
    if step is None:
        raise api_error(422, "invalid_code", "That code is not valid.")
    plain, hashes = new_recovery_codes()
    u.totp_enabled, u.recovery_codes, u.totp_last_step = True, hashes, step
    audit.record(db, "auth.totp_enabled", user=u, entity="user", entity_id=u.id)
    db.commit()
    return {"recovery_codes": plain}


class PasswordIn(Strict):
    password: str = Field(max_length=256)


@router.post("/auth/totp/disable", status_code=204)
def totp_disable(body: PasswordIn, p: PrincipalDep, db: DbDep) -> None:
    u = p.user
    if u.totp_required:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "totp_required",
            "Your Firm Admin requires two-step sign-in for your account, so it cannot be turned off.",
        )
    if not verify_password(u.password_hash, body.password):
        raise api_error(status.HTTP_403_FORBIDDEN, "invalid_credentials", "The password is wrong.")
    u.totp_enabled, u.totp_secret_enc, u.recovery_codes, u.totp_last_step = False, None, [], None
    audit.record(db, "auth.totp_disabled", user=u, entity="user", entity_id=u.id)
    db.commit()
