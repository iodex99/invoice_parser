"""Users, companies, the audit trail, the dashboard and the privacy statement."""

from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Annotated, Any, Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, File, Form, Query, UploadFile, status
from fastapi.responses import Response
from invoice_engine import gstin as gstin_mod
from invoice_engine.classify import VoucherCategory
from pydantic import Field, ValidationError
from sqlalchemy import String, cast, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session as DbSession
from sqlalchemy.orm.exc import StaleDataError
from tally_templates.masters import MAX_FILES, TallyMastersError
from tally_templates.transactions import renames
from tally_templates.vouchers import LedgerMapping

from . import audit
from .access import (
    AccessError,
    add_creator,
    can_see,
    companies_of,
    forget_user,
    people_of,
    sees_all,
    set_companies,
    set_people,
    visible,
)
from .backup import BackupError, BackupInfo, create_backup, list_backups
from .company_masters import AddedMasterIn, MasterError, added_out, clean_added, known_names, name_key, prune_added
from .company_memory import (
    as_applied,
    combined,
    follow_tally,
    gone_in_use,
    gone_names,
    keep_decisions,
    keep_replaced,
    memory_view,
    note_hand_changes,
    open_settings,
    rename_decided,
    rename_kept,
    rename_mapping,
    say_usual_ways,
    suggested_settings,
    tell_changes,
)
from .db import (
    AuditLog,
    Batch,
    CaptureSession,
    Company,
    Document,
    Export,
    Job,
    Session,
    TallyMasterImport,
    User,
    utcnow,
)
from .deps import (
    CanBackup,
    CanManageCompanies,
    CanManageSettings,
    CanManageUsers,
    CanView,
    CanViewAudit,
    DbDep,
    StateDep,
    api_error,
    aware,
)
from .processing import recheck_open_documents
from .retention import DeletionError, delete_company
from .routes_auth import USERNAME_PATTERN, Strict, _check_password, user_out
from .security import Perm, Role, hash_password
from .tally_files import Attached, Before, attach, read_company_files, store_bills, stored_bills
from .user_import import MAX_BYTES as MAX_IMPORT_BYTES
from .user_import import MAX_ROWS as MAX_IMPORT_ROWS
from .user_import import (
    Candidate,
    UserImportError,
    candidate_out,
    candidates_from_sheet,
    new_password,
    read_sheet,
    template_csv,
    template_xlsx,
)
from .user_import import check as check_people

router = APIRouter(prefix="/api")


# ------------------------------------------------------------------------------------------ users
class UserIn(Strict):
    username: str = Field(pattern=USERNAME_PATTERN)
    display_name: str = Field(min_length=1, max_length=128)
    role: Role
    password: str = Field(max_length=256)
    totp_required: bool = False  # must set up two-step sign-in at first sign-in
    # the client companies this person sees (not needed for a Firm Admin, who sees every company)
    company_ids: list[str] = Field(default_factory=list, max_length=5000)


class UserPatch(Strict):
    display_name: str | None = Field(default=None, min_length=1, max_length=128)
    role: Role | None = None
    active: bool | None = None
    totp_required: bool | None = None
    company_ids: list[str] | None = Field(default=None, max_length=5000)


class ResetIn(Strict):
    new_password: str = Field(max_length=256)


def _active_admins(db: DbDep, excluding: str | None = None) -> int:
    q = select(func.count(User.id)).where(User.role == Role.FIRM_ADMIN.value, User.active.is_(True))
    if excluding:
        q = q.where(User.id != excluding)
    return int(db.execute(q).scalar() or 0)


def _user_admin_out(db: DbSession, u: User, companies: dict[str, list[str]] | None = None) -> dict[str, Any]:
    """A person as a Firm Admin sees them: with the companies they see (None: every company, as a Firm Admin)."""
    if sees_all(u):
        return {**user_out(u), "company_ids": None}
    if companies is None:
        companies = companies_of(db, [u.id])
    return {**user_out(u), "company_ids": companies.get(u.id, [])}


def _access_change(fn: Any, *args: Any) -> None:
    try:
        fn(*args)
    except AccessError as e:
        raise api_error(422, "unknown_access_target", str(e)) from e


@router.get("/users")
def list_users(p: CanManageUsers, db: DbDep) -> list[dict[str, Any]]:
    q = select(User).where(User.deleted_at.is_(None)).order_by(User.username)
    companies = companies_of(db)
    return [_user_admin_out(db, u, companies) for u in db.execute(q).scalars()]


@router.post("/users", status_code=201)
def create_user(body: UserIn, p: CanManageUsers, db: DbDep, state: StateDep) -> dict[str, Any]:
    if db.execute(select(User.id).where(User.username == body.username)).scalar():
        raise api_error(status.HTTP_409_CONFLICT, "username_taken", "That username is already in use.")
    _check_password(body.password, body.username)
    u = User(
        username=body.username,
        display_name=body.display_name,
        role=body.role.value,
        password_hash=hash_password(body.password),
        must_change_password=True,
        totp_required=body.totp_required,
    )
    db.add(u)
    db.flush()
    audit.record(
        db,
        "user.created",
        user=p.user,
        entity="user",
        entity_id=u.id,
        details={"username": u.username, "role": u.role, "totp_required": u.totp_required},
    )
    if body.company_ids and not sees_all(u):
        _access_change(set_companies, db, state.settings, u, body.company_ids, p.user)
    db.commit()
    return _user_admin_out(db, u)


@router.get("/users/import-template")
def users_template(
    p: CanManageUsers, db: DbDep, kind: Annotated[Literal["xlsx", "csv"], Query(alias="format")] = "xlsx"
) -> Response:
    """The template for adding many people at once; the Excel one lists the current companies to copy from."""
    if kind == "csv":
        return Response(
            template_csv(),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="Users_template.csv"'},
        )
    names = db.execute(select(Company.name).where(Company.archived.is_(False)).order_by(Company.name)).scalars()
    return Response(
        template_xlsx(list(names)),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="Users_template.xlsx"'},
    )


@router.post("/users/import")
def read_users_file(p: CanManageUsers, db: DbDep, file: Annotated[UploadFile, File()]) -> dict[str, Any]:
    """Read a filled-in Users template and check every row. Nothing is created here."""
    try:
        rows = read_sheet(file.file.read(MAX_IMPORT_BYTES + 1))
    except UserImportError as e:
        raise api_error(422, e.code, str(e)) from e
    people = candidates_from_sheet(db, rows)
    check_people(db, people)
    return {"people": [candidate_out(x) for x in people]}


class BulkUserIn(Strict):
    row: int | None = Field(default=None, ge=1, le=1_000_000)  # where it came from in the file, for messages
    username: str = Field(max_length=128)
    display_name: str = Field(max_length=256)
    role: Role
    password: str | None = Field(default=None, max_length=256)  # None: the app makes one
    totp_required: bool = False
    company_ids: list[str] = Field(default_factory=list, max_length=5000)


class BulkIn(Strict):
    users: list[BulkUserIn] = Field(min_length=1, max_length=MAX_IMPORT_ROWS)


@router.post("/users/bulk", status_code=201)
def create_users(body: BulkIn, p: CanManageUsers, db: DbDep, state: StateDep) -> dict[str, Any]:
    """Create many people at once: every one of them, or (if any has a problem) none."""
    people = [
        Candidate(
            row=u.row,
            username=u.username.strip().lower(),
            display_name=" ".join(u.display_name.split()),
            role=u.role,
            company_ids=[] if u.role == Role.FIRM_ADMIN else list(dict.fromkeys(u.company_ids)),
            totp_required=u.totp_required,
            password=u.password or None,
        )
        for u in body.users
    ]
    check_people(db, people)
    bad = [x for x in people if x.problems]
    if bad:
        raise api_error(
            422,
            "rows_have_problems",
            f"{len(bad)} of {len(people)} people have problems, so nobody was created. Fix them and try again.",
            people=[{"row": x.row, "username": x.username, "problems": x.problems} for x in people],
        )
    made: list[tuple[User, str, bool]] = []
    for x in people:
        assert x.role is not None
        password = x.password or new_password()
        u = User(
            username=x.username,
            display_name=x.display_name,
            role=x.role.value,
            password_hash=hash_password(password),
            must_change_password=True,
            totp_required=x.totp_required,
        )
        db.add(u)
        db.flush()
        audit.record(
            db,
            "user.created",
            user=p.user,
            entity="user",
            entity_id=u.id,
            details={"username": u.username, "role": u.role, "totp_required": u.totp_required, "source": "import"},
        )
        if x.company_ids and not sees_all(u):
            _access_change(set_companies, db, state.settings, u, x.company_ids, p.user)
        made.append((u, password, x.password is None))
    try:
        db.commit()
    except IntegrityError as e:  # someone took one of the usernames a moment ago
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "username_taken", "A username was just taken. Try again.") from e
    companies = companies_of(db, [u.id for u, _, _ in made])
    return {
        "users": [
            {**_user_admin_out(db, u, companies), "temporary_password": pw, "password_made_here": generated}
            for u, pw, generated in made
        ]
    }


def _get_user(db: DbDep, user_id: str) -> User:
    u = db.get(User, user_id)
    if u is None or u.deleted_at is not None:
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "User not found.")
    return u


@router.patch("/users/{user_id}")
def update_user(user_id: str, body: UserPatch, p: CanManageUsers, db: DbDep, state: StateDep) -> dict[str, Any]:
    u = _get_user(db, user_id)
    changes = body.model_dump(exclude_none=True, exclude={"company_ids"})
    demoting = (body.role and body.role != Role.FIRM_ADMIN) or body.active is False
    if body.active is False and u.id == p.user.id:
        raise api_error(status.HTTP_409_CONFLICT, "self", "You cannot switch off your own account.")
    if u.role == Role.FIRM_ADMIN.value and demoting and _active_admins(db, excluding=u.id) == 0:
        raise api_error(status.HTTP_409_CONFLICT, "last_admin", "At least one active Firm Admin must remain.")
    if "display_name" in changes:
        u.display_name = changes["display_name"]
    if body.role:
        u.role = body.role.value
    if body.active is not None:
        u.active = body.active
        if not body.active:
            db.execute(update(Session).where(Session.user_id == u.id).values(revoked=True))
    if body.totp_required is not None:
        # signed-in sessions are kept: until it is set up, they can do nothing but set it up
        u.totp_required = body.totp_required
    if changes:
        audit.record(
            db,
            "user.updated",
            user=p.user,
            entity="user",
            entity_id=u.id,
            details={k: (v.value if isinstance(v, Role) else v) for k, v in changes.items()},
        )
    if body.company_ids is not None and not sees_all(u):
        _access_change(set_companies, db, state.settings, u, body.company_ids, p.user)
    db.commit()
    return _user_admin_out(db, u)


@router.delete("/users/{user_id}")
def delete_user(user_id: str, p: CanManageUsers, db: DbDep) -> dict[str, Any]:
    """Remove an account. One with work recorded against it (batches, exports, phone capture sessions) is kept for
    that history under its name, but can no longer sign in, is not listed, and its username becomes free again."""
    u = _get_user(db, user_id)
    if u.id == p.user.id:
        raise api_error(status.HTTP_409_CONFLICT, "own_account", "You cannot delete your own account.")
    if u.role == Role.FIRM_ADMIN.value and u.active and _active_admins(db, excluding=u.id) == 0:
        raise api_error(status.HTTP_409_CONFLICT, "last_admin", "At least one active Firm Admin must remain.")
    used = any(
        db.execute(select(func.count()).select_from(model).where(column == u.id)).scalar()
        for model, column in (
            (Batch, Batch.created_by),
            (Export, Export.created_by),
            (CaptureSession, CaptureSession.user_id),
        )
    )
    username = u.username
    db.execute(update(Session).where(Session.user_id == u.id).values(revoked=True))
    if used:
        u.active = False
        u.deleted_at = utcnow()
        u.username = f"deleted-{u.id[:12]}"  # frees the username for a new account; the history keeps the name
        u.password_hash, u.totp_enabled, u.totp_secret_enc, u.recovery_codes = "!", False, None, []
        forget_user(db, u)
    else:
        db.delete(u)
    audit.record(
        db,
        "user.deleted",
        user=p.user,
        entity="user",
        entity_id=user_id,
        details={"username": username, "kept_for_history": used},
    )
    db.commit()
    return {"deleted": user_id, "kept_for_history": used}


@router.post("/users/{user_id}/reset-password", status_code=204)
def reset_password(user_id: str, body: ResetIn, p: CanManageUsers, db: DbDep) -> None:
    """Set a temporary password; the user must change it at next sign-in. Also unlocks the account."""
    u = _get_user(db, user_id)
    _check_password(body.new_password, u.username)
    u.password_hash = hash_password(body.new_password)
    u.must_change_password = True
    u.failed_attempts, u.locked_until = 0, None
    db.execute(update(Session).where(Session.user_id == u.id).values(revoked=True))
    audit.record(db, "user.password_reset", user=p.user, entity="user", entity_id=u.id)
    db.commit()


@router.post("/users/{user_id}/reset-totp", status_code=204)
def reset_totp(user_id: str, p: CanManageUsers, db: DbDep) -> None:
    """For a user who lost their authenticator and recovery codes. Where two-step sign-in is required for them,
    they are asked to set it up again at their next step."""
    u = _get_user(db, user_id)
    u.totp_enabled, u.totp_secret_enc, u.recovery_codes, u.totp_last_step = False, None, [], None
    audit.record(db, "user.totp_reset", user=p.user, entity="user", entity_id=u.id)
    db.commit()


# ------------------------------------------------------------------------------------------ companies
class CompanySettings(Strict):
    received_credit_note_as: VoucherCategory = VoucherCategory.DEBIT_NOTE


class CompanyIn(Strict):
    name: str = Field(min_length=1, max_length=256)
    gstins: list[str] = Field(default_factory=list, max_length=50)
    aliases: list[str] = Field(default_factory=list, max_length=50)
    pans: list[str] = Field(default_factory=list, max_length=20)
    state_code: str | None = Field(default=None, pattern=r"^\d{2}$")
    ledger_mapping: dict[str, Any] | None = None
    settings: CompanySettings | None = None
    tally_import_id: str | None = Field(default=None, max_length=32)
    # masters created in the client's Tally after its file was read (see ``company_masters``)
    added_masters: list[AddedMasterIn] | None = Field(default=None, max_length=2000)
    # Firm Admin only: who works on the company (user ids). Without it, whoever adds the company sees it.
    people: list[str] | None = Field(default=None, max_length=1000)


class CompanyPatch(Strict):
    version: int
    name: str | None = Field(default=None, min_length=1, max_length=256)
    gstins: list[str] | None = Field(default=None, max_length=50)
    aliases: list[str] | None = Field(default=None, max_length=50)
    pans: list[str] | None = Field(default=None, max_length=20)
    state_code: str | None = Field(default=None, pattern=r"^\d{2}$")
    ledger_mapping: dict[str, Any] | None = None
    settings: CompanySettings | None = None
    archived: bool | None = None
    tally_import_id: str | None = Field(default=None, max_length=32)
    added_masters: list[AddedMasterIn] | None = Field(default=None, max_length=2000)
    people: list[str] | None = Field(default=None, max_length=1000)


class AddMastersIn(Strict):
    """Names an export asked for that are now created in the client's Tally."""

    masters: list[AddedMasterIn] = Field(min_length=1, max_length=500)


def company_out(c: Company, people: list[str] | None = None) -> dict[str, Any]:
    """``people`` (who works on it) is given to Firm Admins only; others get None."""
    return {
        "id": c.id,
        "name": c.name,
        "gstins": c.gstins,
        "aliases": c.aliases,
        "pans": c.pans,
        "state_code": c.state_code,
        "ledger_mapping": LedgerMapping.model_validate(c.ledger_mapping).model_dump(),
        "settings": CompanySettings.model_validate(c.settings or {}).model_dump(mode="json"),
        "archived": c.archived,
        "tally_masters": (
            {
                "imported_at": c.tally_masters.get("imported_at"),
                "counts": c.tally_masters.get("counts", {}),
                "transactions": c.tally_masters.get("transactions"),
                # transactions can be added without choosing the masters file again
                "can_add_transactions": bool(c.tally_masters.get("book")),
            }
            if c.tally_masters
            else None
        ),
        "added_masters": added_out(c.added_masters),
        "people": people,
        "version": c.version,
    }


def _company_view(db: DbSession, c: Company, viewer: User) -> dict[str, Any]:
    return company_out(c, people_of(db, [c.id]).get(c.id, []) if sees_all(viewer) else None)


def _only_admin_chooses_people(p: Any, people: list[str] | None) -> None:
    if people is not None and not sees_all(p.user):
        raise api_error(status.HTTP_403_FORBIDDEN, "forbidden", "Only a Firm Admin can choose who works on a company.")


def _clean_gstins(raw: list[str]) -> list[str]:
    out: list[str] = []
    for g in raw:
        g = g.strip().upper().replace(" ", "")
        chk = gstin_mod.validate(g)
        if not chk.valid:
            raise api_error(
                422,
                "invalid_gstin",
                f"{g} is not a valid GSTIN ({chk.reason or 'checksum failed'}).",
            )
        if g not in out:
            out.append(g)
    return out


def _clean_pans(raw: list[str]) -> list[str]:
    import re

    out = []
    for p in raw:
        p = p.strip().upper()
        if not re.fullmatch(r"[A-Z]{5}\d{4}[A-Z]", p):
            raise api_error(422, "invalid_pan", f"{p} is not a valid PAN.")
        if p not in out:
            out.append(p)
    return out


def _mapping(raw: dict[str, Any]) -> dict[str, Any]:
    unknown = sorted(set(raw) - set(LedgerMapping.model_fields))
    if unknown:  # a mistyped setting must not be silently ignored
        raise api_error(422, "invalid_ledger_mapping", f"Unknown ledger settings: {', '.join(unknown)}.")
    try:
        out: dict[str, Any] = LedgerMapping.model_validate(raw).model_dump(mode="json")
        return out
    except ValidationError as e:
        raise api_error(422, "invalid_ledger_mapping", str(e)) from e


def _added(
    entries: list[AddedMasterIn], c: Company | None, tally_masters: dict[str, Any] | None, user: User
) -> list[dict[str, Any]]:
    try:
        return clean_added(
            entries,
            existing=c.added_masters if c else None,
            file_names=(tally_masters or {}).get("names"),
            user_id=user.id,
            now=utcnow(),
        )
    except MasterError as e:
        raise api_error(422, "invalid_master", str(e)) from e


def _added_change(before: list[dict[str, Any]] | None, after: list[dict[str, Any]]) -> dict[str, int]:
    """How many hand-added masters came and went: counts only, as names are client data."""
    old = {(e.get("kind"), name_key(str(e.get("name", "")))) for e in before or [] if isinstance(e, dict)}
    new = {(e["kind"], name_key(e["name"])) for e in after}
    return {"added": len(new - old), "removed": len(old - new)}


def _get_company(db: DbDep, company_id: str, viewer: User) -> Company:
    c = db.get(Company, company_id)
    if c is None or not can_see(db, viewer, c.id):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "Company not found.")
    return c


@router.get("/companies")
def list_companies(p: CanView, db: DbDep, include_archived: bool = False) -> list[dict[str, Any]]:
    q = select(Company).where(visible(Company.id, p.user)).order_by(Company.name)
    if not include_archived:
        q = q.where(Company.archived.is_(False))
    people = people_of(db) if sees_all(p.user) else None
    return [company_out(c, people.get(c.id, []) if people is not None else None) for c in db.execute(q).scalars()]


@router.post("/companies", status_code=201)
def create_company(body: CompanyIn, p: CanManageCompanies, db: DbDep, app: StateDep) -> dict[str, Any]:
    _only_admin_chooses_people(p, body.people)
    gstins = _clean_gstins(body.gstins)
    state = body.state_code or (gstins[0][:2] if gstins else None)
    c = Company(
        name=body.name.strip(),
        gstins=gstins,
        aliases=[a.strip() for a in body.aliases if a.strip()],
        pans=_clean_pans(body.pans),
        state_code=state,
        ledger_mapping=_mapping(body.ledger_mapping or {}),
        settings=(body.settings or CompanySettings()).model_dump(mode="json"),
    )
    files: Attached | None = None
    if body.tally_import_id:
        files = attach(None, _take_tally_import(db, body.tally_import_id, p.user.id))
        c.tally_masters = files.masters
    if body.ledger_mapping:
        read = files.suggested if files else {}
        asked = {k for k in (files.open if files else []) if k in body.ledger_mapping and k not in read}
        note_hand_changes(c, {}, c.ledger_mapping, read, answered=asked)
    if body.added_masters:
        c.added_masters = _added(body.added_masters, None, c.tally_masters, p.user)
    db.add(c)
    db.flush()
    details: dict[str, Any] = {"name": c.name}
    if c.tally_masters:
        details["tally_masters"] = c.tally_masters["counts"]
    if files is not None and files.bills is not None:
        store_bills(db, c.id, files.bills, files.reads)
        details["tally_bills"] = len(files.bills)
    if c.added_masters:
        details["added_masters"] = len(c.added_masters)
    audit.record(db, "company.created", user=p.user, entity="company", entity_id=c.id, details=details)
    add_creator(db, c, p.user)
    if body.people:
        _access_change(set_people, db, app.settings, c, body.people, p.user)
    db.commit()
    return _company_view(db, c, p.user)


@router.get("/companies/{company_id}")
def get_company(company_id: str, p: CanView, db: DbDep) -> dict[str, Any]:
    return _company_view(db, _get_company(db, company_id, p.user), p.user)


@router.patch("/companies/{company_id}")
def update_company(
    company_id: str, body: CompanyPatch, p: CanManageCompanies, db: DbDep, state: StateDep
) -> dict[str, Any]:
    _only_admin_chooses_people(p, body.people)
    c = _get_company(db, company_id, p.user)
    if c.version != body.version:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "stale",
            "Someone else changed this company. Reload it.",
            current_version=c.version,
        )
    proposed: dict[str, Any] = {}
    if body.name is not None:
        proposed["name"] = body.name.strip()
    if body.gstins is not None:
        proposed["gstins"] = _clean_gstins(body.gstins)
    if body.aliases is not None:
        proposed["aliases"] = [a.strip() for a in body.aliases if a.strip()]
    if body.pans is not None:
        proposed["pans"] = _clean_pans(body.pans)
    if body.state_code is not None:
        proposed["state_code"] = body.state_code
    if body.ledger_mapping is not None:
        proposed["ledger_mapping"] = _mapping(body.ledger_mapping)
    if body.settings is not None:
        proposed["settings"] = body.settings.model_dump(mode="json")
    if body.archived is not None:
        proposed["archived"] = body.archived
    files: Attached | None = None
    if body.tally_import_id:
        files = attach(c.tally_masters, _take_tally_import(db, body.tally_import_id, p.user.id))
        proposed["tally_masters"] = files.masters
    masters = proposed.get("tally_masters", c.tally_masters)
    if body.added_masters is not None:
        proposed["added_masters"] = _added(body.added_masters, c, masters, p.user)
    elif "tally_masters" in proposed:
        # the new file is the record again: a hand-added name it holds is no longer kept as added by hand
        proposed["added_masters"] = prune_added(c.added_masters, (masters or {}).get("names"))
    if (proposed.get("added_masters") or []) == [] and not c.added_masters:
        proposed.pop("added_masters", None)  # nothing then, nothing now: not a change
    # the client sends the whole form; only what actually differs is written and audited
    changed = [k for k, v in proposed.items() if getattr(c, k) != v]
    details: dict[str, Any] = {"fields": changed}
    if "added_masters" in changed:
        details["added_masters"] = _added_change(c.added_masters, proposed["added_masters"])
    renamed = files.renamed if files else {}
    if renamed:
        details["renamed_in_tally"] = rename_kept(db, c, renamed)
    if "ledger_mapping" in changed or (files is not None and "ledger_mapping" in proposed):
        before = rename_mapping(c.ledger_mapping or {}, renamed)
        # the form keeps the answers given before once files were read for the company; until then it proposes its own
        standing = files.open if files is not None and c.tally_masters else []
        note_hand_changes(c, before, proposed["ledger_mapping"], files.suggested if files else None, standing=standing)
    for k in changed:
        setattr(c, k, proposed[k])
    if files is not None and files.bills is not None:
        store_bills(db, c.id, files.bills, files.reads)
        details["tally_bills"] = len(files.bills)
    if files is not None or ({"ledger_mapping", "added_masters"} & set(changed) and _something_gone(c)):
        found = recheck_open_documents(db, c)
        if files is not None and files.bills is not None:
            details["documents_already_in_tally"] = found
    if changed:
        audit.record(db, "company.updated", user=p.user, entity="company", entity_id=c.id, details=details)
    # who works on it is not part of the company's details: changing it does not change the company's version
    if body.people is not None:
        _access_change(set_people, db, state.settings, c, body.people, p.user)
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Someone else changed this company. Reload it.") from e
    return _company_view(db, c, p.user)


@router.get("/companies/{company_id}/masters")
def company_masters(company_id: str, p: CanView, db: DbDep) -> dict[str, Any]:
    """The master names read from the client's Tally file (by kind), for finding a name and checking typed ones."""
    c = _get_company(db, company_id, p.user)
    tm = c.tally_masters or {}
    return {"imported_at": tm.get("imported_at"), "names": tm.get("names") or {}, "added": added_out(c.added_masters)}


@router.post("/companies/{company_id}/masters")
def add_company_masters(company_id: str, body: AddMastersIn, p: CanManageCompanies, db: DbDep) -> dict[str, Any]:
    """Note masters as created in the client's Tally (from an export's "create these first" list).

    Adds to the hand-added list and keeps what is there, so it needs no version: names already known are skipped."""
    c = _get_company(db, company_id, p.user)
    before = list(c.added_masters or [])
    current = [AddedMasterIn.model_validate({k: e.get(k) for k in ("kind", "name", "under", "gstin")}) for e in before]
    after = _added([*current, *body.masters], c, c.tally_masters, p.user)
    change = _added_change(before, after)
    if change["added"]:
        c.added_masters = after
        audit.record(
            db,
            "company.masters_added",
            user=p.user,
            entity="company",
            entity_id=c.id,
            details={"added": change["added"]},
        )
        if _something_gone(c):
            recheck_open_documents(db, c)
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Someone else changed this company. Try again.") from e
    return {
        "added": change["added"],
        "skipped": len(body.masters) - change["added"],
        "company": _company_view(db, c, p.user),
    }


@router.delete("/companies/{company_id}")
def delete_company_route(
    company_id: str,
    p: CanManageSettings,
    db: DbDep,
    state: StateDep,
    version: Annotated[int, Query()],
    reason: Annotated[str, Query(min_length=3, max_length=500)],
    confirm_name: Annotated[str, Query(max_length=256)],
) -> dict[str, Any]:
    """Firm Admin only: delete a client company and everything kept for it on this server (see
    ``retention.delete_company``). The company's name must be typed to confirm. Archiving keeps it instead."""
    c = _get_company(db, company_id, p.user)
    if c.version != version:
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Someone else changed this company. Reload it.")
    if " ".join(confirm_name.split()).casefold() != " ".join(c.name.split()).casefold():
        raise api_error(422, "name_mismatch", "Type the company's name exactly to delete it.")
    try:
        removed = delete_company(db, state.settings, c, user=p.user, reason=reason)
    except DeletionError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", str(e)) from e
    db.commit()
    return {"deleted": company_id, **removed}


# ------------------------------------------------------------------------------------------ Tally masters
TALLY_IMPORT_TTL = timedelta(days=1)


def _expired(imp: TallyMasterImport) -> bool:
    created = aware(imp.created_at)
    return created is None or created < utcnow() - TALLY_IMPORT_TTL


def _take_tally_import(db: DbSession, import_id: str, user_id: str) -> dict[str, Any]:
    """The masters read by this user for the company being saved; used once."""
    imp = db.get(TallyMasterImport, import_id)
    if imp is None or imp.created_by != user_id or _expired(imp):
        raise api_error(
            status.HTTP_404_NOT_FOUND,
            "tally_import_not_found",
            "The Tally files read earlier have expired. Choose them again.",
        )
    data = dict(imp.data)
    db.delete(imp)
    return data


def _something_gone(c: Company) -> bool:
    """Open bills may be held for a name Tally no longer has: a change to the settings or names may settle them."""
    return bool((c.tally_masters or {}).get("gone"))


def _gone_note(settings: list[str]) -> str:
    more = f"; and {len(settings) - 5} more" if len(settings) > 5 else ""
    return (
        f"No longer in Tally, but still used here: {'; '.join(settings[:5])}{more}. Choose others in the ledger "
        "settings. Bills not approved yet that would use them are held for review."
    )


@router.post("/tally-masters", status_code=201)
def read_tally_masters(
    p: CanManageCompanies,
    db: DbDep,
    files: Annotated[list[UploadFile] | None, File()] = None,
    file: Annotated[UploadFile | None, File()] = None,
    company_id: Annotated[str | None, Form(max_length=32)] = None,
    previous: Annotated[str | None, Form(max_length=32)] = None,
) -> dict[str, Any]:
    """Read TallyPrime exports (JSON), masters and transactions in any order, and suggest the company's details and
    ledger settings. Nothing about any company changes here: the suggestion fills the form, and what is kept from the
    files is attached to the company when it is saved with the returned ``import_id``.

    Transactions on their own need masters read before: for the company (``company_id``), or a moment ago in the same
    form (``previous``: the import id that answer gave)."""
    uploads = [*(files or []), *([file] if file else [])]
    if not uploads:
        raise api_error(422, "empty", "Choose the files exported from Tally.")
    if len(uploads) > MAX_FILES:
        raise api_error(422, "too_many_files", f"Choose at most {MAX_FILES} files at a time.")
    known = Before()
    c: Company | None = None
    if company_id:
        c = _get_company(db, company_id, p.user)
        known.masters = known.saved = c.tally_masters
        known.tds_parties = list((c.ledger_mapping or {}).get("tds_parties") or {})
        # how the company's bills were booked counts from everything read before, not only from these files
        known.bills = stored_bills(db, c.id)
        known.added = [e["name"] for e in c.added_masters or [] if e.get("kind") == "Ledger"]
        known.added_godowns = [e["name"] for e in c.added_masters or [] if e.get("kind") == "Godown"]
    form = db.get(TallyMasterImport, previous) if previous else None
    if form is not None and form.created_by == p.user.id and not _expired(form):
        known.masters = form.data
        known.pending = form.data if form.data.get("bills") is not None else None
    names = [Path(u.filename or "").name[:128] for u in uploads]
    try:
        sug, keep, learned = read_company_files([u.file for u in uploads], names, known)
    except TallyMastersError as e:
        raise api_error(422, e.code, str(e)) from e
    renamed = keep.get("renamed") or {}
    current: dict[str, Any] | None = None
    if c is not None:
        current = rename_mapping(c.ledger_mapping or {}, renamed)
        # only a file of masters says what Tally no longer has; ledgers added by hand since are in Tally too
        names_now = known_names(keep, c.added_masters) if any(s.label != "Transactions" for s in sug.sources) else None
        say_usual_ways(sug, current, learned)
        keep_replaced(sug, current, keep.get("replaced") or {})
        keep_decisions(sug, current, rename_decided(c.decided, renamed) or {}, names_now)
        after = Company(tally_masters=keep, added_masters=c.added_masters)
        settings = as_applied(current, sug, keep_answers=bool(c.tally_masters))
        if lost := gone_in_use(settings, gone_names(after)):
            sug.notes.insert(0, _gone_note(lost))
    answers_stand = c is not None and bool(c.tally_masters)
    tell_changes(sug, current, learned, keep_answers=answers_stand, replaced=keep.get("replaced"))
    if renamed:
        count = sum(len(v) for v in renamed.values())
        some = [f"“{a}” is now “{b}”" for v in renamed.values() for a, b in v.items()]
        sug.notes.insert(
            0,
            f"Renamed in Tally, and followed here: {'; '.join(some[:3])}"
            + (f"; and {count - 3} more." if count > 3 else "."),
        )
    # files read one after the other in the same form: what the earlier ones suggested was not typed by a person either
    earlier = (form.data.get("suggested") or {}) if known.masters is not known.saved and form is not None else {}
    if earlier and form is not None:
        earlier = rename_mapping(earlier, renames(form.data.get("ids") or {}, keep.get("ids") or {}))
    keep["suggested"] = combined(earlier, suggested_settings(sug))
    keep["open"] = sorted(open_settings(sug))
    for old in db.execute(select(TallyMasterImport)).scalars():
        if _expired(old):
            db.delete(old)
    imp = TallyMasterImport(created_by=p.user.id, data=keep)
    db.add(imp)
    db.flush()
    # counts only: ledger and party names are client data and stay out of the audit trail
    audit.record(db, "tally_masters.read", user=p.user, entity="tally_import", entity_id=imp.id, details=sug.counts)
    db.commit()
    return {
        "import_id": imp.id,
        **sug.model_dump(mode="json"),
        "names": keep["names"],
        "transactions": keep.get("transactions"),
        "renamed": renamed,
    }


class FollowTallyIn(Strict):
    """One setting to take back from Tally: its key, and the supplier or kind of voucher in a setting kept by name."""

    version: int
    key: Literal[
        "use_inventory", "godown", "bill_by_bill", "deduct_tds", "voucher_type_names", "purchase_ledger_by_party"
    ]
    name: str | None = Field(default=None, min_length=1, max_length=256)


@router.get("/companies/{company_id}/memory")
def company_memory(company_id: str, p: CanView, db: DbDep) -> dict[str, Any]:
    """What the app knows about how this company books, with the bills it comes from and what a person chose."""
    c = _get_company(db, company_id, p.user)
    return {**memory_view(db, c, stored_bills(db, c.id)), "version": c.version}


@router.post("/companies/{company_id}/memory/follow")
def company_follow_tally(company_id: str, body: FollowTallyIn, p: CanManageCompanies, db: DbDep) -> dict[str, Any]:
    """Set one setting to the way the client's bills in Tally show, in place of what was chosen here."""
    c = _get_company(db, company_id, p.user)
    if c.version != body.version:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "stale",
            "Someone else changed this company. Reload it.",
            current_version=c.version,
        )
    by_name = body.key in ("voucher_type_names", "purchase_ledger_by_party")
    if by_name != (body.name is not None):
        raise api_error(422, "invalid_name", "Say which supplier or voucher kind it is for, and only there.")
    bills = stored_bills(db, c.id)
    if not follow_tally(c, bills, body.key, body.name):
        raise api_error(status.HTTP_409_CONFLICT, "tally_does_not_say", "The bills in Tally do not settle this.")
    # which setting, never the names: they are client data
    audit.record(
        db,
        "company.booking_changed",
        user=p.user,
        entity="company",
        entity_id=c.id,
        details={"settings": [body.key], "from": "tally"},
    )
    if _something_gone(c):
        recheck_open_documents(db, c)
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Someone else changed this company. Reload it.") from e
    return {**memory_view(db, c, bills), "version": c.version, "ledger_mapping": c.ledger_mapping}


# ------------------------------------------------------------------------------------------ audit
IST = ZoneInfo("Asia/Kolkata")


def _ist_day_start(d: date) -> datetime:
    """The start of an Indian day as the naive-UTC time the audit log stores."""
    return datetime.combine(d, time.min, IST).astimezone(UTC).replace(tzinfo=None)


@router.get("/audit")
def list_audit(
    p: CanViewAudit,
    db: DbDep,
    limit: int = Query(100, ge=1, le=1000),
    before_id: int | None = Query(None, ge=0, le=2**31 - 1),  # audit ids are 32-bit integers
    after_id: int | None = Query(None, ge=0, le=2**31 - 1),
    action: str | None = Query(None, max_length=64),
    entity_id: str | None = Query(None, max_length=64),
    user: str | None = Query(None, max_length=64),
    q: str | None = Query(None, max_length=100),
    date_from: date | None = None,
    date_to: date | None = None,
    order: Literal["newest", "oldest"] = "newest",
) -> list[dict[str, Any]]:
    """Newest first, paged with ``before_id``; or oldest first, paged with ``after_id``. Dates are Indian days."""
    if date_from and date_to and date_from > date_to:
        raise api_error(422, "invalid_request", "The from date is after the to date.")
    newest = order == "newest"
    q_ = select(AuditLog).order_by(AuditLog.id.desc() if newest else AuditLog.id.asc()).limit(limit)
    if before_id:
        q_ = q_.where(AuditLog.id < before_id)
    if after_id:
        q_ = q_.where(AuditLog.id > after_id)
    if action:  # a prefix, matched literally ("%" and "_" are not wildcards)
        q_ = q_.where(AuditLog.action.startswith(action, autoescape=True))
    if entity_id:
        q_ = q_.where(AuditLog.entity_id == entity_id)
    if user:
        q_ = q_.where(AuditLog.username == user)
    if date_from:
        q_ = q_.where(AuditLog.ts >= _ist_day_start(date_from))
    if date_to:
        q_ = q_.where(AuditLog.ts < _ist_day_start(date_to + timedelta(days=1)))
    for word in (q or "").lower().split()[:8]:  # every word, anywhere: who, what, which record or the details
        q_ = q_.where(
            or_(
                *(
                    func.lower(col).contains(word, autoescape=True)
                    for col in (AuditLog.username, AuditLog.action, AuditLog.entity_id, cast(AuditLog.details, String))
                )
            )
        )
    return [
        {
            "id": r.id,
            "ts": r.ts.isoformat() + "Z",
            "user": r.username,
            "action": r.action,
            "entity": r.entity,
            "entity_id": r.entity_id,
            "details": r.details,
        }
        for r in db.execute(q_).scalars()
    ]


@router.get("/audit/people")
def audit_people(p: CanViewAudit, db: DbDep) -> list[str]:
    """Everyone who appears in the audit log, for its filter: past accounts too, by the name recorded."""
    q = (
        select(AuditLog.username)
        .where(AuditLog.username.is_not(None))
        .distinct()
        .order_by(AuditLog.username)
        .limit(500)
    )
    return [u for u in db.execute(q).scalars() if u]


@router.get("/audit/verify")
def verify_audit(p: CanViewAudit, db: DbDep) -> dict[str, Any]:
    ok, broken = audit.verify_chain(db)
    return {"intact": ok, "first_broken_id": broken}


# ------------------------------------------------------------------------------------------ dashboard
@router.get("/dashboard")
def dashboard(p: CanView, db: DbDep, state: StateDep, company_id: str | None = None) -> dict[str, Any]:
    mine = visible(Document.company_id, p.user)
    q = select(Document.status, func.count(Document.id)).where(mine).group_by(Document.status)
    if company_id:
        q = q.where(Document.company_id == company_id)
    by_status = dict(db.execute(q).all())
    jobs = dict(db.execute(select(Job.state, func.count(Job.id)).group_by(Job.state)).all())
    bq = select(Batch).where(visible(Batch.company_id, p.user)).order_by(Batch.created_at.desc()).limit(10)
    if company_id:
        bq = bq.where(Batch.company_id == company_id)
    avg = db.execute(select(func.avg(Document.processing_seconds)).where(Document.processing_seconds.is_not(None)))
    backups = list_backups(state.settings) if p.can(Perm.BACKUP) else []
    # Facts for the "getting started" checklist; each is cheap and none reveals another user's data.
    onboarding = {
        "companies": db.execute(
            select(func.count(Company.id)).where(Company.archived.is_(False), visible(Company.id, p.user))
        ).scalar_one(),
        "users": db.execute(select(func.count(User.id)).where(User.active.is_(True))).scalar_one(),
        "documents": db.execute(select(func.count(Document.id)).where(mine)).scalar_one(),
        "approved_or_exported": db.execute(
            select(func.count(Document.id)).where(mine, Document.status.in_(("approved", "exported")))
        ).scalar_one(),
        "exports": db.execute(select(func.count(Export.id)).where(visible(Export.company_id, p.user))).scalar_one(),
        "my_totp_enabled": bool(p.user.totp_enabled),
        "last_backup_at": backups[0].created_at if backups else None,
    }
    return {
        "onboarding": onboarding,
        "documents_by_status": by_status,
        "queue": {"queued": jobs.get("queued", 0), "running": jobs.get("running", 0), "failed": jobs.get("failed", 0)},
        "average_processing_seconds": round(float(avg.scalar() or 0), 2),
        "recent_batches": [
            {
                "id": b.id,
                "name": b.name,
                "status": b.status,
                "company_id": b.company_id,
                "created_at": b.created_at.isoformat(),
            }
            for b in db.execute(bq).scalars()
        ],
    }


# ------------------------------------------------------------------------------------------ backups
def _backup_out(b: BackupInfo) -> dict[str, Any]:
    return {
        "name": b.path.name,
        "created_at": b.created_at,
        "size_bytes": b.size_bytes,
        "files": b.files,
        "schema_revision": b.schema_revision,
    }


@router.get("/backups")
def get_backups(p: CanBackup, state: StateDep) -> dict[str, Any]:
    s = state.settings
    return {
        "folder": str(s.backups_dir),
        "automatic_every_hours": s.auto_backup_hours,
        "keep_automatic": s.auto_backup_keep,
        "backups": [_backup_out(b) for b in list_backups(s)],
    }


@router.post("/backups", status_code=201)
def make_backup(p: CanBackup, db: DbDep, state: StateDep) -> dict[str, Any]:
    try:
        info = create_backup(state.settings)
    except BackupError as e:
        raise api_error(500, "backup_failed", str(e)) from e
    audit.record(db, "backup.created", user=p.user, details={"name": info.path.name, "files": info.files})
    db.commit()
    return _backup_out(info)


# ------------------------------------------------------------------------------------------ privacy
@router.get("/privacy")
def privacy(p: CanView, state: StateDep) -> dict[str, Any]:
    """Facts for the in-app Privacy & Security centre. Kept in step with docs/NETWORK_ENDPOINTS.md."""
    s = state.settings
    return {
        "processing": "All document reading (OCR, extraction, validation, export) runs on this server. "
        "No document, image, text, client name, GSTIN, amount or ledger is sent anywhere.",
        "data_location": str(s.data_dir),
        "database": "PostgreSQL" if s.db_url.startswith("postgresql") else "SQLite",
        "api_bind_address": f"{s.host}:{s.port}",
        "outbound_endpoints": [
            {
                "purpose": "Licence activation and renewal check",
                "url": s.license_server_url,
                "sends": ["licence key", "installation id (random)", "app version", "seat count in use"],
                "never_sends": [
                    "documents",
                    "extracted data",
                    "client or company names",
                    "GSTINs",
                    "user names",
                    "file names",
                    "IP of users",
                    "usage analytics",
                ],
            },
            {
                "purpose": "Update check (signed release manifest)",
                "url": s.license_server_url,
                "sends": ["app version", "update channel"],
                "never_sends": ["anything else"],
            },
        ],
        "telemetry": "None. There is no analytics, crash upload or remote access.",
        "ai_services": "None. No cloud AI or OCR service is used.",
        "retention": {
            "days": s.retention_days,
            "policy": (
                f"Exported, rejected, duplicate and excluded documents, and export packages, are deleted "
                f"{s.retention_days} days after their last change."
                if s.retention_days
                else "Documents are kept until a Firm Admin deletes them."
            ),
            "backups": f"Automatic backups keep the last {s.auto_backup_keep}; deleted documents leave the backups "
            "as old ones are pruned.",
        },
    }
