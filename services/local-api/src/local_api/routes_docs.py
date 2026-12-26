"""Batches, uploads, document review and decisions, and Tally export packages."""

from __future__ import annotations

import hashlib
import io
import logging
import uuid
from datetime import date, timedelta
from pathlib import Path
from typing import Annotated, Any, Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, File, Query, UploadFile, status
from fastapi.responses import FileResponse, Response
from invoice_engine.classify import VoucherCategory
from invoice_engine.duplicates import invoice_no_key
from pydantic import Field, model_validator
from sqlalchemy import Float, String, cast, func, or_, select, update
from sqlalchemy.orm import object_session
from sqlalchemy.orm.exc import StaleDataError
from tally_templates.masters import missing_masters
from tally_templates.masters_book import MastersPlan, file_digest, plan_masters, write_masters_workbook
from tally_templates.package import ExportItem, PackageVerificationError, build_export_workbook
from tally_templates.vouchers import BuildIssue, LedgerMapping

from . import audit
from .access import can_see, visible
from .booking import build_document, tally_items
from .company_masters import known_names
from .db import Batch, Company, Document, Export, Job, LearningRule, User, new_id, utcnow
from .deps import (
    CanApprove,
    CanExport,
    CanManageSettings,
    CanReview,
    CanUpload,
    CanView,
    DbDep,
    StateDep,
    api_error,
    aware,
)
from .export_choices import ExportChoices, chosen, plan, remember
from .export_choices import apply as apply_choices
from .learning import learn_from, rule_out
from .page_split import file_parts, join_documents, split_document
from .processing import (
    EditError,
    UploadRejected,
    apply_edits,
    apply_item_ops,
    effective_classification,
    enqueue,
    evaluate_document,
    iter_exportable,
    load_invoice,
    revalidate,
    safe_display_name,
    store_upload,
)
from .retention import DeletionError, delete_batch, delete_document, delete_export, masters_path
from .routes_auth import Strict
from .tally_files import IN_TALLY, find_bill, in_tally_issue

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api")

IST = ZoneInfo("Asia/Kolkata")
XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

LOCK_TTL = timedelta(minutes=15)
EDITABLE = {"needs_review", "auto_ready", "blocked"}
DECIDED = {"approved", "rejected", "duplicate", "excluded"}
MAX_OFFSET = 2**31 - 1  # larger values overflow the database's integer (SQLite raised a 500)


# A company someone may not see (see ``access``) answers exactly as one that does not exist: 404, same message.
def _company(db: DbDep, company_id: str, user: User) -> Company:
    c = db.get(Company, company_id)
    if c is None or c.archived or not can_see(db, user, c.id):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "Company not found.")
    return c


def _seen_company(db: DbDep, company_id: str, user: User) -> None:
    """For listings, which also work for an archived company."""
    if db.get(Company, company_id) is None or not can_see(db, user, company_id):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "Company not found.")


def _batch(db: DbDep, batch_id: str, user: User) -> Batch:
    b = db.get(Batch, batch_id)
    if b is None or not can_see(db, user, b.company_id):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "Upload not found.")
    return b


def _doc(db: DbDep, doc_id: str, user: User) -> Document:
    d = db.get(Document, doc_id)
    if d is None or not can_see(db, user, d.company_id):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "Document not found.")
    return d


def _stale(d: Document) -> Any:
    return api_error(
        status.HTTP_409_CONFLICT,
        "stale",
        "This document changed since you opened it. Reload it.",
        current_version=d.version,
    )


def _commit(db: DbDep, d: Document) -> None:
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        db.refresh(d)
        raise _stale(d) from e


def _check_version(d: Document, version: int) -> None:
    if d.version != version:
        raise _stale(d)


def _lock_holder(d: Document) -> str | None:
    at = aware(d.locked_at)
    if d.locked_by and at and utcnow() - at < LOCK_TTL:
        return d.locked_by
    return None


def _check_lock(d: Document, user_id: str) -> None:
    holder = _lock_holder(d)
    if holder and holder != user_id:
        # colleagues may see who is reviewing (display name only), so they can coordinate
        session = object_session(d)
        u = session.get(User, holder) if session is not None else None
        raise api_error(
            status.HTTP_423_LOCKED,
            "locked",
            f"{u.display_name if u else 'Another user'} is reviewing this document.",
            locked_by=holder,
            locked_by_name=u.display_name if u else None,
        )


def _names(db: Any, user_ids: set[str]) -> dict[str, str]:
    ids = [u for u in user_ids if u]
    if not ids or db is None:
        return {}
    return dict(db.execute(select(User.id, User.display_name).where(User.id.in_(ids))).all())


def doc_summary(d: Document, names: dict[str, str] | None = None) -> dict[str, Any]:
    """``names`` maps user ids to display names for a page of documents; looked up one by one without it."""
    holder = _lock_holder(d)
    if holder and names is None:
        names = _names(object_session(d), {holder})
    cls = d.classification or {}
    ext = d.extraction or {}
    sup = (ext.get("supplier") or {}).get("legal_name") or {}
    buy = (ext.get("buyer") or {}).get("legal_name") or {}
    num = ((ext.get("document") or {}).get("invoice_number")) or {}
    return {
        "id": d.id,
        "batch_id": d.batch_id,
        "company_id": d.company_id,
        "original_name": d.original_name,
        "part_index": d.part_index,
        "pages": [d.page_from, d.page_to],
        "page_count": d.page_count,
        "pages_fixed": d.pages_fixed,
        "status": d.status,
        "status_reason": d.status_reason,
        "route": d.route,
        "score": d.score,
        "category": cls.get("category"),
        "invoice_number": num.get("user_value") or num.get("value"),
        "invoice_date": d.invoice_date,
        "grand_total": d.grand_total,
        "supplier": sup.get("user_value") or sup.get("value"),
        "buyer": buy.get("user_value") or buy.get("value"),
        "duplicates": len(d.duplicate_candidates or []),
        "version": d.version,
        "locked_by": holder,
        # colleagues see who has it open (display name only), so they can coordinate
        "locked_by_name": (names or {}).get(holder) if holder else None,
        "updated_at": d.updated_at.isoformat() if d.updated_at else None,
    }


def doc_detail(d: Document) -> dict[str, Any]:
    db = object_session(d)
    names = _names(db, {u for u in (_lock_holder(d), d.reviewed_by) if u})
    return {
        **doc_summary(d, names),
        "extraction": d.extraction,
        "classification": d.classification,
        "duplicate_candidates": d.duplicate_candidates,
        "duplicate_of": d.duplicate_of,
        "file_kind": d.file_kind,
        "sha256": d.sha256,
        "engine_version": d.engine_version,
        "processing_seconds": d.processing_seconds,
        "reviewed_by": d.reviewed_by,
        "reviewed_by_name": names.get(d.reviewed_by) if d.reviewed_by else None,
        "reviewed_at": d.reviewed_at.isoformat() if d.reviewed_at else None,
        "exported_in": d.exported_in,
        "file_parts": [_part_out(x) for x in file_parts(db, d)] if db is not None else [],
    }


def _part_out(d: Document) -> dict[str, Any]:
    s = doc_summary(d, {})
    return {k: s[k] for k in ("id", "pages", "status", "invoice_number", "supplier", "version")}


# ------------------------------------------------------------------------------------------ batches
class BatchIn(Strict):
    name: str = Field(min_length=1, max_length=256)


@router.post("/companies/{company_id}/batches", status_code=201)
def create_batch(company_id: str, body: BatchIn, p: CanUpload, db: DbDep) -> dict[str, Any]:
    c = _company(db, company_id, p.user)
    b = Batch(company_id=c.id, name=body.name.strip(), created_by=p.user.id)
    db.add(b)
    db.flush()
    audit.record(db, "batch.created", user=p.user, entity="batch", entity_id=b.id, details={"company_id": c.id})
    db.commit()
    return batch_out(db, b)


def batch_out(db: DbDep, b: Batch) -> dict[str, Any]:
    counts = dict(
        db.execute(
            select(Document.status, func.count(Document.id)).where(Document.batch_id == b.id).group_by(Document.status)
        ).all()
    )
    return {
        "id": b.id,
        "company_id": b.company_id,
        "name": b.name,
        "status": b.status,
        "created_at": b.created_at.isoformat(),
        "documents_by_status": counts,
        "documents": sum(counts.values()),
    }


@router.get("/companies/{company_id}/batches")
def list_batches(company_id: str, p: CanView, db: DbDep, limit: int = Query(50, ge=1, le=500)) -> list[dict[str, Any]]:
    _seen_company(db, company_id, p.user)
    q = select(Batch).where(Batch.company_id == company_id).order_by(Batch.created_at.desc()).limit(limit)
    return [batch_out(db, b) for b in db.execute(q).scalars()]


@router.get("/batches/{batch_id}")
def get_batch(batch_id: str, p: CanView, db: DbDep) -> dict[str, Any]:
    return batch_out(db, _batch(db, batch_id, p.user))


@router.post("/batches/{batch_id}/files", status_code=201)
def upload_files(
    batch_id: str, p: CanUpload, db: DbDep, state: StateDep, files: Annotated[list[UploadFile], File()]
) -> dict[str, Any]:
    b = _batch(db, batch_id, p.user)
    if b.status in ("cancelled", "done"):
        raise api_error(status.HTTP_409_CONFLICT, "batch_closed", "This upload was stopped. Start a new one.")
    max_bytes = state.settings.max_upload_mb * 1024 * 1024
    accepted, rejected = [], []
    for f in files:
        name = safe_display_name(f.filename or "")
        try:
            path, digest, size, kind = store_upload(state.settings, b.company_id, f.file, max_bytes)
        except UploadRejected as e:
            rejected.append({"name": name, "reason": str(e)})
            continue
        d = Document(
            batch_id=b.id,
            company_id=b.company_id,
            original_name=name,
            stored_path=str(path),
            sha256=digest,
            size_bytes=size,
            file_kind=kind.value,
        )
        db.add(d)
        db.flush()
        enqueue(db, d)
        accepted.append(d)
    audit.record(
        db,
        "batch.files_added",
        user=p.user,
        entity="batch",
        entity_id=b.id,
        details={"accepted": len(accepted), "rejected": len(rejected)},
    )
    db.commit()
    return {"accepted": [doc_summary(d) for d in accepted], "rejected": rejected}


def _set_batch_status(db: DbDep, b: Batch, new: str, p: Any) -> dict[str, Any]:
    allowed = {"paused": {"open"}, "open": {"paused"}, "cancelled": {"open", "paused"}}
    if b.status not in allowed[new]:
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", f"An upload that is {b.status} cannot be {new}.")
    b.status = new
    if new == "cancelled":
        db.execute(update(Job).where(Job.batch_id == b.id, Job.state == "queued").values(state="cancelled"))
        db.execute(
            update(Document)
            .where(Document.batch_id == b.id, Document.status == "queued")
            .values(status="excluded", status_reason="Stopped before it was read.", version=Document.version + 1)
        )
    audit.record(
        db,
        f"batch.{ {'paused': 'paused', 'open': 'resumed', 'cancelled': 'cancelled'}[new] }",
        user=p.user,
        entity="batch",
        entity_id=b.id,
    )
    db.commit()
    return batch_out(db, b)


@router.post("/batches/{batch_id}/pause")
def pause_batch(batch_id: str, p: CanUpload, db: DbDep) -> dict[str, Any]:
    return _set_batch_status(db, _batch(db, batch_id, p.user), "paused", p)


@router.post("/batches/{batch_id}/resume")
def resume_batch(batch_id: str, p: CanUpload, db: DbDep) -> dict[str, Any]:
    return _set_batch_status(db, _batch(db, batch_id, p.user), "open", p)


@router.post("/batches/{batch_id}/cancel")
def cancel_batch(batch_id: str, p: CanUpload, db: DbDep) -> dict[str, Any]:
    return _set_batch_status(db, _batch(db, batch_id, p.user), "cancelled", p)


@router.patch("/batches/{batch_id}")
def rename_batch(batch_id: str, body: BatchIn, p: CanUpload, db: DbDep) -> dict[str, Any]:
    b = _batch(db, batch_id, p.user)
    name = body.name.strip()
    if not name:
        raise api_error(422, "invalid", "Give the upload a name.")
    if name != b.name:
        b.name = name
        audit.record(db, "batch.renamed", user=p.user, entity="batch", entity_id=b.id)
        db.commit()
    return batch_out(db, b)


@router.delete("/batches/{batch_id}")
def delete_batch_route(
    batch_id: str,
    p: CanManageSettings,
    db: DbDep,
    state: StateDep,
    reason: Annotated[str, Query(min_length=3, max_length=500)],
) -> dict[str, Any]:
    """Firm Admin only: delete a batch and every invoice in it, with their stored files. Refused while any of them
    is being read. Export packages already made stay; their invoices stay counted in them."""
    b = _batch(db, batch_id, p.user)
    try:
        removed = delete_batch(db, state.settings, b, user=p.user, reason=reason)
    except DeletionError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", str(e)) from e
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Something changed meanwhile. Try again.") from e
    return {"deleted": batch_id, **removed}


# ------------------------------------------------------------------------------------------ documents
@router.get("/documents")
def list_documents(
    p: CanView,
    db: DbDep,
    company_id: str | None = None,
    batch_id: str | None = None,
    status_: Annotated[list[str] | None, Query(alias="status")] = None,
    q: Annotated[str | None, Query(max_length=100)] = None,
    sort: Annotated[str, Query(pattern="^(created|invoice_date|total|status|name)$")] = "created",
    order: Annotated[str, Query(pattern="^(asc|desc)$")] = "asc",
    limit: int = Query(100, ge=1, le=1000),
    offset: int = Query(0, ge=0, le=MAX_OFFSET),
    date_from: date | None = None,
    date_to: date | None = None,
    category: Annotated[list[Literal["sales", "purchase", "credit_note", "debit_note"]] | None, Query()] = None,
    duplicates: bool = False,
) -> dict[str, Any]:
    """List documents. ``q`` searches file name, invoice number, supplier GSTIN and the extracted text of the
    invoice (names, amounts). ``date_from``/``date_to`` keep invoices dated in that range (as read or corrected;
    undated ones are left out), ``category`` the voucher types, ``duplicates`` only possible duplicates.
    ``counts`` gives the number per status for the same filters except status, so filter tabs can show totals
    without another request."""
    if date_from and date_to and date_from > date_to:
        raise api_error(422, "invalid_request", "The from date is after the to date.")
    base = select(Document).where(visible(Document.company_id, p.user))
    if company_id:
        base = base.where(Document.company_id == company_id)
    if batch_id:
        base = base.where(Document.batch_id == batch_id)
    if date_from:
        base = base.where(Document.invoice_date >= date_from.isoformat())
    if date_to:
        base = base.where(Document.invoice_date <= date_to.isoformat())
    if category:
        base = base.where(Document.classification["category"].as_string().in_(category))
    if duplicates:
        listed = func.coalesce(cast(Document.duplicate_candidates, String), "[]")
        base = base.where(listed.not_in(["[]", "null", ""]))
    term = (q or "").strip()
    if term:
        esc = term.replace("\\", "\\\\").replace("%", r"\%").replace("_", r"\_")
        like = f"%{esc}%"
        conds = [
            Document.original_name.ilike(like, escape="\\"),
            Document.supplier_key.ilike(like, escape="\\"),
            Document.grand_total == term.replace(",", ""),
        ]
        if inv_key := invoice_no_key(term):
            conds.append(Document.invoice_no_key.ilike(f"%{inv_key}%"))
        if len(term) >= 3:
            conds.append(cast(Document.extraction, String).ilike(like, escape="\\"))
        base = base.where(or_(*conds))
    sub = base.subquery()
    counts: dict[str, int] = dict(db.execute(select(sub.c.status, func.count()).group_by(sub.c.status)).all())
    query = base.where(Document.status.in_(status_)) if status_ else base
    total = db.execute(select(func.count()).select_from(query.subquery())).scalar()
    key = {
        "created": Document.created_at,
        "invoice_date": Document.invoice_date,
        "total": cast(Document.grand_total, Float),
        "status": Document.status,
        "name": Document.original_name,
    }[sort]
    ordering = (key.desc() if order == "desc" else key.asc(), Document.created_at, Document.part_index)
    rows = list(db.execute(query.order_by(*ordering).limit(limit).offset(offset)).scalars())
    names = _names(db, {h for d in rows if (h := _lock_holder(d))})
    return {"total": total, "counts": counts, "items": [doc_summary(d, names) for d in rows]}


@router.get("/documents/{doc_id}")
def get_document(doc_id: str, p: CanView, db: DbDep) -> dict[str, Any]:
    return doc_detail(_doc(db, doc_id, p.user))


@router.get("/documents/{doc_id}/file")
def get_file(doc_id: str, p: CanView, db: DbDep, state: StateDep) -> FileResponse:
    d = _doc(db, doc_id, p.user)
    path = Path(d.stored_path).resolve()
    if not path.is_relative_to(state.settings.documents_dir.resolve()) or not path.exists():
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "The stored file is missing.")
    media = {
        "pdf": "application/pdf",
        "png": "image/png",
        "jpeg": "image/jpeg",
        "tiff": "image/tiff",
        "bmp": "image/bmp",
        "webp": "image/webp",
    }.get(d.file_kind or "", "application/octet-stream")
    return FileResponse(path, media_type=media, headers={"Content-Disposition": "inline"})


@router.get("/documents/{doc_id}/pages/{page}")
def get_page_image(
    doc_id: str, page: int, p: CanView, db: DbDep, state: StateDep, dpi: int = Query(110, ge=50, le=200)
) -> Response:
    """A page rendered to PNG for the review screen (cached on disk by file hash, page and resolution)."""
    from invoice_engine.imaging import load_image
    from invoice_engine.pdftext import render_page

    d = _doc(db, doc_id, p.user)
    if d.page_count is not None and not 0 <= page < d.page_count:
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "No such page.")
    cache = state.settings.cache_dir / "pages" / d.sha256[:2] / f"{d.sha256}-{page}-{dpi}.png"
    if cache.exists():
        return Response(cache.read_bytes(), media_type="image/png")
    password = state.box.open(d.password_enc) if d.password_enc else None
    try:
        if d.file_kind == "pdf":
            img = render_page(Path(d.stored_path), page, dpi=dpi, password=password)
        else:
            frames = load_image(d.stored_path)
            img = frames[page]
            scale = min(1.0, 1600 / max(img.size))
            if scale < 1:
                img = img.resize((round(img.width * scale), round(img.height * scale)))
    except (IndexError, OSError, ValueError) as e:
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "The page could not be rendered.") from e
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="PNG", optimize=True)
    data = buf.getvalue()
    cache.parent.mkdir(parents=True, exist_ok=True)
    # Written aside and moved into place, so a second viewer of the same page never reads half a picture.
    part = cache.with_name(f"{cache.name}.{uuid.uuid4().hex}.tmp")
    try:
        part.write_bytes(data)
        part.replace(cache)
    except OSError:  # another viewer has the finished picture open; theirs is the same
        part.unlink(missing_ok=True)
    return Response(data, media_type="image/png")


@router.post("/documents/{doc_id}/lock")
def lock_document(doc_id: str, p: CanReview, db: DbDep) -> dict[str, Any]:
    """Take (or refresh) the advisory review lock so two people do not review the same invoice at once."""
    d = _doc(db, doc_id, p.user)
    _check_lock(d, p.user.id)
    # the lock is not a content change: do not bump the version
    db.execute(
        update(Document)
        .where(Document.id == d.id)
        .values(locked_by=p.user.id, locked_at=utcnow())
        .execution_options(synchronize_session=False)
    )
    db.commit()
    db.refresh(d)
    return doc_summary(d)


@router.delete("/documents/{doc_id}/lock", status_code=204)
def unlock_document(doc_id: str, p: CanReview, db: DbDep) -> None:
    d = _doc(db, doc_id, p.user)
    if d.locked_by == p.user.id:
        db.execute(
            update(Document)
            .where(Document.id == d.id)
            .values(locked_by=None, locked_at=None)
            .execution_options(synchronize_session=False)
        )
        db.commit()


class ClaimIn(Strict):
    candidates: list[str] = Field(min_length=1, max_length=2000)


@router.post("/documents/claim-next")
def claim_next(body: ClaimIn, p: CanReview, db: DbDep) -> dict[str, Any]:
    """Open the first of ``candidates`` (in order) that nobody else is reviewing, taking its review lock in the same
    step, so two people working through one queue never land on the same invoice. Invoices a colleague has open are
    skipped and named; ones this person may not see, or that no longer exist, are left out. A document that is not
    up for review (approved, exported ...) is returned as it is, to look at."""
    skipped: list[dict[str, Any]] = []
    for doc_id in dict.fromkeys(body.candidates):
        d = db.get(Document, doc_id)
        if d is None or not can_see(db, p.user, d.company_id):
            continue
        if d.status not in EDITABLE:
            return {"document_id": d.id, "skipped": skipped}
        now = utcnow()
        free = or_(
            Document.locked_by.is_(None),
            Document.locked_by == p.user.id,
            Document.locked_at.is_(None),
            Document.locked_at < now - LOCK_TTL,
        )
        # one conditional UPDATE: of two people pressing Next at the same moment, only one gets the invoice
        taken = db.execute(
            update(Document)
            .where(Document.id == d.id, Document.status.in_(EDITABLE), free)
            .values(locked_by=p.user.id, locked_at=now)
            .execution_options(synchronize_session=False)
        )
        db.commit()
        if getattr(taken, "rowcount", 0) == 1:
            return {"document_id": d.id, "skipped": skipped}
        db.refresh(d)
        holder = _lock_holder(d)
        if holder and holder != p.user.id:
            skipped.append({"id": d.id, "locked_by_name": _names(db, {holder}).get(holder)})
            continue
        return {"document_id": d.id, "skipped": skipped}  # decided meanwhile: still there to look at
    return {"document_id": None, "skipped": skipped}


class EditIn(Strict):
    version: int
    changes: dict[str, Any] = Field(default_factory=dict, max_length=200)
    category: VoucherCategory | None = None
    # line operations run before `changes`, so `changes` can fill in a line added in the same request
    add_lines: int = Field(default=0, ge=0, le=50)
    remove_lines: list[int] = Field(default_factory=list, max_length=500)
    restore_lines: list[int] = Field(default_factory=list, max_length=500)


@router.patch("/documents/{doc_id}")
def edit_document(doc_id: str, body: EditIn, p: CanReview, db: DbDep) -> dict[str, Any]:
    """Save reviewer corrections. Original extracted values and their evidence are kept beside the corrections."""
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    _check_lock(d, p.user.id)
    if d.status not in EDITABLE:
        raise api_error(status.HTTP_409_CONFLICT, "not_editable", f"A document that is {d.status} cannot be edited.")
    if not d.extraction:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "no_extraction",
            "No invoice was read from this file, so there is nothing to correct. Exclude or reject it instead.",
        )
    inv = load_invoice(d)
    try:
        line_ops = apply_item_ops(inv, add=body.add_lines, remove=body.remove_lines, restore=body.restore_lines)
        touched = apply_edits(inv, body.changes)
    except EditError as e:
        raise api_error(422, "invalid_edit", str(e)) from e
    revalidate(inv)
    cls = dict(d.classification or {})
    if body.category is not None:
        cls["override_category"] = body.category.value
        d.classification = cls
    evaluate_document(db, d, inv, _company(db, d.company_id, p.user))
    if body.category is not None and not (d.classification or {}).get("override_category"):
        raise api_error(
            422,
            "company_not_found",
            "Correct the party GSTIN or name so the company is found before choosing the voucher type.",
        )
    audit.record(
        db,
        "document.edited",
        user=p.user,
        entity="document",
        entity_id=d.id,
        details={"fields": touched, "category": body.category.value if body.category else None, **line_ops},
    )
    _commit(db, d)
    return doc_detail(d)


class DecisionIn(Strict):
    version: int
    reason: str | None = Field(default=None, max_length=500)


def _errors(d: Document) -> list[dict[str, Any]]:
    return [i for i in (d.extraction or {}).get("issues", []) if i.get("severity") == "error"]


@router.post("/documents/{doc_id}/approve")
def approve(doc_id: str, body: DecisionIn, p: CanApprove, db: DbDep) -> dict[str, Any]:
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    _check_lock(d, p.user.id)
    if d.status not in EDITABLE:
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", f"A document that is {d.status} cannot be approved.")
    errs = _errors(d)
    if errs:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "has_errors",
            "Fix the errors before approving.",
            errors=[e.get("message") for e in errs],
        )
    if not (d.classification or {}).get("category"):
        raise api_error(status.HTTP_409_CONFLICT, "no_category", "Choose the voucher type before approving.")
    d.status, d.status_reason = "approved", None
    d.reviewed_by, d.reviewed_at = p.user.id, utcnow()
    d.locked_by = d.locked_at = None
    learned = learn_from(db, load_invoice(d), _company(db, d.company_id, p.user), p.user, d.id) if d.extraction else 0
    audit.record(
        db,
        "document.approved",
        user=p.user,
        entity="document",
        entity_id=d.id,
        details={"route": d.route, "score": d.score, "rules_learned": learned},
    )
    _commit(db, d)
    return doc_summary(d)


class BulkApproveIn(Strict):
    document_ids: list[str] = Field(min_length=1, max_length=2000)


@router.post("/documents/bulk-approve")
def bulk_approve(body: BulkApproveIn, p: CanApprove, db: DbDep) -> dict[str, Any]:
    """Approve documents the engine marked auto-ready (every critical field strong, no warnings). Anything else
    is skipped and must be reviewed one by one."""
    approved, skipped = [], []
    for doc_id in body.document_ids:
        d = db.get(Document, doc_id)
        if (
            d is None
            or not can_see(db, p.user, d.company_id)
            or d.status != "auto_ready"
            or _errors(d)
            or _lock_holder(d) not in (None, p.user.id)
        ):
            skipped.append(doc_id)
            continue
        d.status, d.reviewed_by, d.reviewed_at = "approved", p.user.id, utcnow()
        approved.append(doc_id)
    audit.record(
        db,
        "document.bulk_approved",
        user=p.user,
        entity="document",
        details={"approved": len(approved), "skipped": len(skipped), "ids": approved[:500]},
    )
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Some documents changed meanwhile. Try again.") from e
    return {"approved": approved, "skipped": skipped}


def _decide(db: DbDep, p: Any, d: Document, new_status: str, reason: str | None, action: str) -> dict[str, Any]:
    _check_lock(d, p.user.id)
    if d.status not in EDITABLE:
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", f"A document that is {d.status} cannot be changed.")
    d.status, d.status_reason = new_status, reason
    d.reviewed_by, d.reviewed_at = p.user.id, utcnow()
    d.locked_by = d.locked_at = None
    audit.record(db, action, user=p.user, entity="document", entity_id=d.id, details={"reason": reason})
    _commit(db, d)
    return doc_summary(d)


@router.post("/documents/{doc_id}/reject")
def reject(doc_id: str, body: DecisionIn, p: CanReview, db: DbDep) -> dict[str, Any]:
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    return _decide(db, p, d, "rejected", body.reason or "Rejected by reviewer.", "document.rejected")


@router.post("/documents/{doc_id}/exclude")
def exclude(doc_id: str, body: DecisionIn, p: CanReview, db: DbDep) -> dict[str, Any]:
    """Not an accounting voucher (quotation, statement, cancelled invoice ...): keep it, never export it."""
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    return _decide(db, p, d, "excluded", body.reason or "Not an accounting voucher.", "document.excluded")


class DuplicateIn(Strict):
    version: int
    duplicate_of: str = Field(max_length=32)


@router.post("/documents/{doc_id}/mark-duplicate")
def mark_duplicate(doc_id: str, body: DuplicateIn, p: CanReview, db: DbDep) -> dict[str, Any]:
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    other = _doc(db, body.duplicate_of, p.user)
    if other.company_id != d.company_id or other.id == d.id:
        raise api_error(422, "invalid_duplicate", "Pick another document of this company.")
    d.duplicate_of = other.id
    return _decide(db, p, d, "duplicate", f"Duplicate of {other.original_name}", "document.marked_duplicate")


@router.post("/documents/{doc_id}/reopen")
def reopen(doc_id: str, body: DecisionIn, p: CanApprove, db: DbDep) -> dict[str, Any]:
    """Undo approve / reject / duplicate / exclude. Exported documents stay exported (they are in Tally files)."""
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    if d.status not in DECIDED:
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", f"A document that is {d.status} cannot be reopened.")
    d.status, d.duplicate_of, d.reviewed_by, d.reviewed_at = "needs_review", None, None, None
    if d.extraction:
        evaluate_document(db, d, load_invoice(d), _company(db, d.company_id, p.user))
    audit.record(
        db, "document.reopened", user=p.user, entity="document", entity_id=d.id, details={"reason": body.reason}
    )
    _commit(db, d)
    return doc_summary(d)


class RetryIn(Strict):
    version: int
    password: str | None = Field(default=None, max_length=256)


@router.post("/documents/{doc_id}/retry")
def retry(doc_id: str, body: RetryIn, p: CanUpload, db: DbDep, state: StateDep) -> dict[str, Any]:
    """Process again: after a failure, or with the open password of a protected PDF."""
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    if d.status not in {"failed", "password_required", "unsupported"} or (d.part_index and not d.pages_fixed):
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", "Only failed or locked files can be retried.")
    if body.password:
        d.password_enc = state.box.seal(body.password)
    d.status, d.status_reason = "queued", None
    enqueue(db, d, priority=50)
    audit.record(
        db,
        "document.retried",
        user=p.user,
        entity="document",
        entity_id=d.id,
        details={"with_password": bool(body.password)},
    )
    _commit(db, d)
    return doc_summary(d)


def _open_for_pages(db: DbDep, d: Document, user: User) -> None:
    """Splitting and joining read the pages again, so only an undecided invoice nobody else has open qualifies."""
    _check_lock(d, user.id)
    if d.status not in EDITABLE:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "invalid_state",
            f"The invoice on page {(d.page_from or 0) + 1} is {d.status.replace('_', ' ')}. Reopen it first."
            if d.status in DECIDED
            else f"A document that is {d.status.replace('_', ' ')} cannot be split or joined.",
        )
    b = db.get(Batch, d.batch_id)
    if b is not None and b.status in ("paused", "cancelled"):
        raise api_error(
            status.HTTP_409_CONFLICT,
            "batch_closed",
            "Reading is paused for this upload. Carry on reading first, so the pages can be read again."
            if b.status == "paused"
            else "This upload was stopped, so its pages cannot be read again.",
        )


class SplitIn(Strict):
    version: int
    first_page: int = Field(ge=1, le=100_000)  # of the second invoice, numbered from 0 as in ``pages``


@router.post("/documents/{doc_id}/split")
def split_doc(doc_id: str, body: SplitIn, p: CanReview, db: DbDep) -> dict[str, Any]:
    """These pages hold two invoices: divide them before ``first_page`` and read both again."""
    d = _doc(db, doc_id, p.user)
    _check_version(d, body.version)
    _open_for_pages(db, d, p.user)
    if d.page_from is None or d.page_to is None or not d.page_from < body.first_page <= d.page_to:
        raise api_error(422, "invalid_page", "Choose a page after the first page of this invoice.")
    new = split_document(db, d, body.first_page)
    audit.record(
        db,
        "document.split",
        user=p.user,
        entity="document",
        entity_id=d.id,
        details={"new_document": new.id, "pages": [d.page_from, d.page_to], "new_pages": [new.page_from, new.page_to]},
    )
    _commit(db, d)
    return {"document": doc_summary(d), "new_document": doc_summary(new)}


class JoinIn(Strict):
    version: int
    other_id: str = Field(max_length=32)
    other_version: int


@router.post("/documents/{doc_id}/join")
def join_doc(doc_id: str, body: JoinIn, p: CanReview, db: DbDep, state: StateDep) -> dict[str, Any]:
    """The invoice before or after in the same file is part of this one: put the pages together and read them again.
    The other entry goes; its pages are now this document's."""
    d, other = _doc(db, doc_id, p.user), _doc(db, body.other_id, p.user)
    _check_version(d, body.version)
    _check_version(other, body.other_version)
    parts = file_parts(db, d)
    ids = [x.id for x in parts]
    if d.id == other.id or other.id not in ids or abs(ids.index(d.id) - ids.index(other.id)) != 1:
        raise api_error(422, "not_adjacent", "Only the invoice just before or after in the same file can be joined.")
    _open_for_pages(db, d, p.user)
    _open_for_pages(db, other, p.user)
    first, second = sorted((d, other), key=lambda x: x.page_from or 0)
    if first.page_to is None or second.page_from != first.page_to + 1:
        raise api_error(422, "not_adjacent", "Pages between these two invoices were deleted, so they cannot be joined.")
    join_documents(db, state.settings, d, other, user=p.user)
    audit.record(
        db,
        "document.joined",
        user=p.user,
        entity="document",
        entity_id=d.id,
        details={"joined_document": body.other_id, "pages": [d.page_from, d.page_to]},
    )
    _commit(db, d)
    return {"document": doc_summary(d)}


@router.delete("/documents/{doc_id}")
def delete_doc(
    doc_id: str,
    p: CanManageSettings,
    db: DbDep,
    state: StateDep,
    version: Annotated[int, Query()],
    reason: Annotated[str, Query(min_length=3, max_length=500)],
) -> dict[str, Any]:
    """Firm Admin only: delete a document and, if no other document uses it, its stored file. Allowed in any state
    except while it is being processed, and also when the licence has lapsed. The audit log records the deletion,
    not the contents."""
    d = _doc(db, doc_id, p.user)
    _check_version(d, version)
    _check_lock(d, p.user.id)
    try:
        removed = delete_document(db, state.settings, d, user=p.user, reason=reason, action="document.deleted")
    except DeletionError as e:
        raise api_error(status.HTTP_409_CONFLICT, "invalid_state", str(e)) from e
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Something changed meanwhile. Try again.") from e
    return {"deleted": doc_id, **removed}


# ------------------------------------------------------------------------------------------ exports
class ExportIn(Strict):
    date_from: date | None = None
    date_to: date | None = None
    document_ids: list[str] | None = Field(default=None, max_length=20000)
    choices: ExportChoices | None = None  # how the client's Tally takes these bills; missing: the company's usual way

    @model_validator(mode="after")
    def _range_in_order(self) -> ExportIn:
        if self.date_from and self.date_to and self.date_from > self.date_to:
            raise ValueError("date_from is after date_to")
        return self


def export_out(e: Export) -> dict[str, Any]:
    return {
        "id": e.id,
        "company_id": e.company_id,
        "created_at": e.created_at.isoformat(),
        "exported": e.exported_count,
        "excluded": e.excluded_count,
        "sha256": e.sha256,
        # "xlsx": one Tally workbook; "zip": a package of several, from before exports became a single file
        "file_kind": "zip" if e.path.endswith(".zip") else "xlsx",
        "summary": e.summary,
    }


@router.get("/companies/{company_id}/exports/plan")
def export_plan(
    company_id: str, p: CanExport, db: DbDep, date_from: date | None = None, date_to: date | None = None
) -> dict[str, Any]:
    """What to ask before exporting the approved bills of these dates: the kinds of bill, and how the client's Tally
    takes them, with the company's usual answers."""
    c = _company(db, company_id, p.user)
    bills = []
    for d in iter_exportable(db, c.id, date_from=date_from, date_to=date_to):
        inv = load_invoice(d)
        bills.append(
            (effective_classification(inv, c, (d.classification or {}).get("override_category")).category, inv)
        )
    return {"count": len(bills), **plan(c, bills)}


@router.post("/companies/{company_id}/exports", status_code=201)
def create_export(company_id: str, body: ExportIn, p: CanExport, db: DbDep, state: StateDep) -> dict[str, Any]:
    """Build one verified Tally import workbook from approved documents. It is re-read and checked against the
    template rules before it is released; nothing is marked exported if verification fails."""
    c = _company(db, company_id, p.user)
    docs = list(iter_exportable(db, c.id, date_from=body.date_from, date_to=body.date_to))
    if body.document_ids is not None:
        wanted = set(body.document_ids)
        docs = [d for d in docs if d.id in wanted]
    if not docs:
        raise api_error(status.HTTP_409_CONFLICT, "nothing_to_export", "There are no approved documents to export.")
    choices = body.choices or ExportChoices()
    mapping, changes = apply_choices(c, LedgerMapping.model_validate(c.ledger_mapping or {}), choices)
    items: list[ExportItem] = []
    by_ref: dict[str, Document] = {}
    gstin = c.gstins[0] if c.gstins else None
    in_stock = tally_items(c)
    kinds_in: list[str] = []
    goods = False
    for d in docs:
        ref = f"{d.id[:8]}"
        inv, cls, r = build_document(c, d, mapping, in_stock)
        kind = cls.category.value if cls.category else None
        if choices.kinds is not None and kind not in choices.kinds:
            continue  # another kind of bill: it stays approved for a later export
        by_ref[ref] = d
        if kind and kind not in kinds_in:
            kinds_in.append(kind)
        goods = goods or any(it.quantity.effective for it in inv.active_items)
        issues = list(r.issues)
        booked = find_bill(db, c, inv, cls, mapping)
        if booked:
            issues.append(BuildIssue(IN_TALLY, in_tally_issue(booked).message, "warning"))
        if r.voucher is None and not issues:
            issues.append(BuildIssue("not_built", "The voucher could not be built."))
        items.append(ExportItem(ref, d.original_name, gstin, r.voucher, issues))
    if not items:
        raise api_error(
            status.HTTP_409_CONFLICT, "nothing_to_export", "None of the approved invoices is of the kinds chosen."
        )
    if not any(i.voucher for i in items):  # an empty file would only confuse; say what to fix instead
        first = next((x.message for i in items for x in i.issues if x.severity == "error"), "")
        raise api_error(
            status.HTTP_409_CONFLICT,
            "nothing_to_export",
            f"None of the chosen bills can go into Tally yet. Reopen them and fix what is marked. {first}".strip(),
            held_back=len(items),
        )
    export_id = new_id()
    out = state.settings.exports_dir / c.id / f"{export_id}.xlsx"
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        summary = build_export_workbook(items, out)
    except PackageVerificationError as e:
        audit.record(
            db,
            "export.verification_failed",
            user=p.user,
            entity="company",
            entity_id=c.id,
            details={"error": str(e)[:500]},
        )
        db.commit()
        raise api_error(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            "verification_failed",
            "The export failed its own checks and was not released. Nothing was marked exported.",
        ) from e
    # checked against the masters read from the client's Tally, when the company has them, and those added by hand
    # since (created in Tally after the file was read)
    missing = (
        missing_masters(summary.masters, known_names(c.tally_masters, c.added_masters)) if c.tally_masters else None
    )
    masters_file = _write_masters(items, missing, mapping, masters_path(out))
    exported_refs = {i.source_ref for i in items if i.exportable}
    digest = hashlib.sha256(out.read_bytes()).hexdigest()
    exp = Export(
        id=export_id,
        company_id=c.id,
        created_by=p.user.id,
        path=str(out),
        sha256=digest,
        exported_count=summary.exported,
        excluded_count=summary.excluded,
        summary={
            "workbooks": [{"name": w.name, "vouchers": w.vouchers, "rows": w.rows} for w in summary.workbooks],
            "warnings": summary.warnings[:200],
            "masters": summary.masters,
            "masters_missing": missing,
            "masters_file": masters_file,
            "masters_checked_at": c.tally_masters.get("imported_at") if c.tally_masters else None,
            "excluded": [
                {
                    "document_id": by_ref[i.source_ref].id,
                    "name": i.source_name,
                    "reasons": [x.message for x in i.issues],
                }
                for i in items
                if not i.exportable
            ],
            "tally_import_verified": False,
            "choices": chosen(
                mapping, [k for k in ("purchase", "sales", "credit_note", "debit_note") if k in kinds_in], goods
            ),
        },
    )
    db.add(exp)
    for ref in exported_refs:
        d = by_ref[ref]
        d.status, d.exported_in = "exported", export_id
    audit.record(
        db,
        "export.created",
        user=p.user,
        entity="export",
        entity_id=export_id,
        details={"company_id": c.id, "exported": summary.exported, "excluded": summary.excluded, "sha256": digest},
    )
    if choices.remember:
        changed = remember(c, changes)
        if changed:
            audit.record(
                db,
                "company.booking_changed",
                user=p.user,
                entity="company",
                entity_id=c.id,
                details={"settings": changed, "from_export": export_id},
            )
    try:
        db.commit()
    except StaleDataError as e:
        db.rollback()
        out.unlink(missing_ok=True)
        masters_path(out).unlink(missing_ok=True)
        raise api_error(status.HTTP_409_CONFLICT, "stale", "Documents changed during export. Try again.") from e
    return export_out(exp)


def _write_masters(
    items: list[ExportItem], missing: dict[str, list[str]] | None, mapping: LedgerMapping, path: Path
) -> dict[str, Any] | None:
    """The masters the export needs and Tally lacks, as a second workbook to import first. None when nothing is
    missing, or when that is not known. A workbook that fails its checks is not offered: everything is then left to
    be created by hand."""
    if not missing:
        return None
    vouchers = [i.voucher for i in items if i.exportable and i.voucher]
    plan = plan_masters(vouchers, missing, bill_wise=mapping.bill_by_bill)
    if plan.create and not write_masters_workbook(plan.create, path).passed:
        log.error("the masters workbook failed its checks and was not released")
        path.unlink(missing_ok=True)
        plan = MastersPlan(create=[], by_hand=missing)
    created: dict[str, list[str]] = {}
    for m in plan.create:
        created.setdefault(m.kind, []).append(m.name)
    return {"created": created, "by_hand": plan.by_hand, "sha256": file_digest(path) if plan.create else None}


@router.get("/companies/{company_id}/exports")
def list_exports(company_id: str, p: CanView, db: DbDep) -> list[dict[str, Any]]:
    _seen_company(db, company_id, p.user)
    q = select(Export).where(Export.company_id == company_id).order_by(Export.created_at.desc()).limit(200)
    return [export_out(e) for e in db.execute(q).scalars()]


@router.get("/exports/{export_id}/download")
def download_export(
    export_id: str, p: CanExport, db: DbDep, state: StateDep, part: Literal["vouchers", "masters"] = "vouchers"
) -> FileResponse:
    """The vouchers workbook, or (``part=masters``) the workbook of masters to import before it."""
    e = db.get(Export, export_id)
    if e is None or not can_see(db, p.user, e.company_id):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "Export not found.")
    path, digest = Path(e.path).resolve(), e.sha256
    if part == "masters":
        path, digest = masters_path(path), str(((e.summary or {}).get("masters_file") or {}).get("sha256") or "")
        if not digest:
            raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "This export has no masters file.")
    if not path.is_relative_to(state.settings.exports_dir.resolve()) or not path.exists():
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "The export file is missing.")
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise api_error(status.HTTP_409_CONFLICT, "tampered", "The export file was changed after it was created.")
    # Downloading does not use the export up: it can be downloaded again at any time, by anyone who may export.
    audit.record(db, "export.downloaded", user=p.user, entity="export", entity_id=e.id, details={"part": part})
    db.commit()
    c = db.get(Company, e.company_id)
    safe = "".join(ch if ch.isalnum() else "_" for ch in (c.name if c else "export"))[:60]
    stamp = (aware(e.created_at) or utcnow()).astimezone(IST)  # stored UTC; SQLite gives it back without a zone
    if path.suffix == ".zip":  # made before exports became a single workbook
        return FileResponse(path, media_type="application/zip", filename=f"Tally_{safe}_{stamp:%Y%m%d_%H%M}.zip")
    prefix = "Tally_masters" if part == "masters" else "Tally"
    return FileResponse(path, media_type=XLSX_MEDIA_TYPE, filename=f"{prefix}_{safe}_{stamp:%d-%m-%Y_%H%M}.xlsx")


@router.delete("/exports/{export_id}")
def delete_export_package(
    export_id: str,
    p: CanManageSettings,
    db: DbDep,
    state: StateDep,
    reason: Annotated[str, Query(min_length=3, max_length=500)],
) -> dict[str, Any]:
    """Firm Admin only: delete the server's copy of an export package. Its documents stay marked as exported."""
    e = db.get(Export, export_id)
    if e is None or not can_see(db, p.user, e.company_id):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "Export not found.")
    removed = delete_export(db, state.settings, e, user=p.user, reason=reason, action="export.deleted")
    db.commit()
    return {"deleted": export_id, "file": int(removed)}


# ------------------------------------------------------------------------------------------ learned rules
@router.get("/companies/{company_id}/rules")
def list_rules(company_id: str, p: CanView, db: DbDep, include_inactive: bool = False) -> list[dict[str, Any]]:
    _seen_company(db, company_id, p.user)
    q = select(LearningRule).where(LearningRule.company_id == company_id).order_by(LearningRule.created_at.desc())
    if not include_inactive:
        q = q.where(LearningRule.active.is_(True))
    return [rule_out(r) for r in db.execute(q.limit(1000)).scalars()]


@router.post("/rules/{rule_id}/deactivate")
def deactivate_rule(rule_id: str, p: CanApprove, db: DbDep) -> dict[str, Any]:
    r = db.get(LearningRule, rule_id)
    if r is None or (r.company_id is not None and not can_see(db, p.user, r.company_id)):
        raise api_error(status.HTTP_404_NOT_FOUND, "not_found", "Rule not found.")
    r.active = False
    audit.record(db, "learning.rule_deactivated", user=p.user, entity="learning_rule", entity_id=r.id)
    db.commit()
    return rule_out(r)
