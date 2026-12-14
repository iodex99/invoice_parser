"""Which client companies a person may see.

A Firm Admin sees every company. Everyone else sees only the companies they are listed for: a Firm Admin ticks them
(on the company or on the person), and whoever adds a company is listed for it. Every request that reads or changes a
company's data (its batches, documents and their files, exports, learned rules, phone capture, dashboard counts) is
checked here on the server, and a company someone may not see answers as if it did not exist.

Taking someone off a company also releases their review locks on its documents and closes their phone capture codes
for it, so nothing they had open keeps working.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from sqlalchemy import ColumnElement, delete, select, true, update
from sqlalchemy.orm import Session as DbSession

from . import audit
from .capture import close_session
from .config import Settings
from .db import CaptureSession, Company, CompanyMember, Document, User
from .security import Role


class AccessError(ValueError):
    """A person or company named in an access change does not exist."""


def sees_all(user: User) -> bool:
    return user.role == Role.FIRM_ADMIN.value


def visible(column: Any, user: User) -> ColumnElement[bool]:
    """A filter for queries: rows whose company ``column`` this person may see."""
    if sees_all(user):
        return true()
    mine: ColumnElement[bool] = column.in_(select(CompanyMember.company_id).where(CompanyMember.user_id == user.id))
    return mine


def can_see(db: DbSession, user: User, company_id: str | None) -> bool:
    if sees_all(user):
        return True
    return company_id is not None and db.get(CompanyMember, (company_id, user.id)) is not None


def people_of(db: DbSession, company_ids: Iterable[str] | None = None) -> dict[str, list[str]]:
    """User ids listed for each company (all companies when ``company_ids`` is None)."""
    q = select(CompanyMember.company_id, CompanyMember.user_id).order_by(CompanyMember.added_at)
    if company_ids is not None:
        q = q.where(CompanyMember.company_id.in_(list(company_ids)))
    out: dict[str, list[str]] = {}
    for cid, uid in db.execute(q).all():
        out.setdefault(cid, []).append(uid)
    return out


def companies_of(db: DbSession, user_ids: Iterable[str] | None = None) -> dict[str, list[str]]:
    """Company ids each person is listed for (all people when ``user_ids`` is None)."""
    q = select(CompanyMember.user_id, CompanyMember.company_id)
    if user_ids is not None:
        q = q.where(CompanyMember.user_id.in_(list(user_ids)))
    out: dict[str, list[str]] = {}
    for uid, cid in db.execute(q).all():
        out.setdefault(uid, []).append(cid)
    return out


def add_creator(db: DbSession, company: Company, user: User) -> None:
    """Whoever adds a company works on it; a Firm Admin sees it anyway."""
    if not sees_all(user):
        db.add(CompanyMember(company_id=company.id, user_id=user.id, added_by=user.id))


def set_people(db: DbSession, settings: Settings, company: Company, user_ids: Iterable[str], actor: User) -> bool:
    """List exactly these people for the company. Firm Admins in the list are skipped (they see every company)."""
    wanted = {u.id for u in _people(db, user_ids) if not sees_all(u)}
    have = set(people_of(db, [company.id]).get(company.id, []))
    added, removed = sorted(wanted - have), sorted(have - wanted)
    if not added and not removed:
        return False
    _apply(db, settings, actor, [(company.id, u) for u in added], [(company.id, u) for u in removed])
    names = _usernames(db, [*added, *removed])
    audit.record(
        db,
        "company.people_changed",
        user=actor,
        entity="company",
        entity_id=company.id,
        details={"added": [names[u] for u in added], "removed": [names[u] for u in removed]},
    )
    return True


def set_companies(db: DbSession, settings: Settings, user: User, company_ids: Iterable[str], actor: User) -> bool:
    """List this person for exactly these companies."""
    ids = list(dict.fromkeys(company_ids))
    found = set(db.execute(select(Company.id).where(Company.id.in_(ids))).scalars()) if ids else set()
    if len(found) != len(ids):
        raise AccessError("One of the companies no longer exists. Reload and try again.")
    have = set(companies_of(db, [user.id]).get(user.id, []))
    added, removed = sorted(found - have), sorted(have - found)
    if not added and not removed:
        return False
    _apply(db, settings, actor, [(c, user.id) for c in added], [(c, user.id) for c in removed])
    audit.record(
        db,
        "user.companies_changed",
        user=actor,
        entity="user",
        entity_id=user.id,
        details={"username": user.username, "added": added, "removed": removed},
    )
    return True


def forget_user(db: DbSession, user: User) -> None:
    """A deleted account is listed for no company."""
    db.execute(delete(CompanyMember).where(CompanyMember.user_id == user.id))


def _people(db: DbSession, user_ids: Iterable[str]) -> list[User]:
    ids = list(dict.fromkeys(user_ids))
    users = list(db.execute(select(User).where(User.id.in_(ids), User.deleted_at.is_(None))).scalars()) if ids else []
    if len(users) != len(ids):
        raise AccessError("One of the people no longer exists. Reload and try again.")
    return users


def _usernames(db: DbSession, user_ids: list[str]) -> dict[str, str]:
    if not user_ids:
        return {}
    return dict(db.execute(select(User.id, User.username).where(User.id.in_(user_ids))).all())


def _apply(
    db: DbSession, settings: Settings, actor: User, add: list[tuple[str, str]], remove: list[tuple[str, str]]
) -> None:
    for company_id, user_id in add:
        db.add(CompanyMember(company_id=company_id, user_id=user_id, added_by=actor.id))
    for company_id, user_id in remove:
        db.execute(
            delete(CompanyMember).where(CompanyMember.company_id == company_id, CompanyMember.user_id == user_id)
        )
        # an invoice they had open is free for colleagues at once (the lock is not a content change: no version bump)
        db.execute(
            update(Document)
            .where(Document.company_id == company_id, Document.locked_by == user_id)
            .values(locked_by=None, locked_at=None)
            .execution_options(synchronize_session=False)
        )
        codes = select(CaptureSession).where(
            CaptureSession.company_id == company_id,
            CaptureSession.user_id == user_id,
            CaptureSession.status == "open",
        )
        for s in db.execute(codes).scalars():
            close_session(db, settings, s, actor, "access_removed")
