"""Pages of one uploaded file that were divided into invoices wrongly: split and join them.

The reviewer's division is final: the affected pages are read again as exactly one invoice each
(``Document.pages_fixed``). Values typed on them before belong to the old division and are dropped.
"""

from __future__ import annotations

from sqlalchemy import select, update
from sqlalchemy.orm import Session as DbSession

from .config import Settings
from .db import Document, User
from .processing import enqueue
from .retention import delete_document


def file_parts(db: DbSession, d: Document) -> list[Document]:
    """The invoices of the uploaded file ``d`` came from, in page order (``d`` included)."""
    if d.file_id:
        cond = [Document.file_id == d.file_id]
    else:  # read before migration 0010
        cond = [Document.batch_id == d.batch_id, Document.sha256 == d.sha256, Document.file_id.is_(None)]
    found = sorted(db.execute(select(Document).where(*cond)).scalars(), key=lambda x: x.page_from or 0)
    if len({x.page_from for x in found}) != len(found):
        return [d]  # the same file uploaded twice before 0010: which entries belong together is not known
    return found


def _read_again(db: DbSession, d: Document) -> None:
    d.pages_fixed = True
    d.status, d.status_reason = "queued", None
    d.extraction = d.classification = None
    d.score = d.route = d.book_ledger = None
    d.duplicate_candidates = []
    d.supplier_key = d.invoice_no_key = d.invoice_date = d.grand_total = None
    d.locked_by = d.locked_at = None
    enqueue(db, d, priority=50)  # someone is waiting for it


def _renumber(db: DbSession, d: Document) -> None:
    """ "part 2", "part 3" ... follow the pages. Not a change of content: a colleague who has another part open must not
    be told that it changed, so versions stay."""
    for i, x in enumerate(file_parts(db, d)):
        if x.part_index != i:
            db.execute(
                update(Document)
                .where(Document.id == x.id)
                .values(part_index=i, updated_at=Document.updated_at)
                .execution_options(synchronize_session=False)
            )
            db.expire(x, ["part_index"])


def split_document(db: DbSession, d: Document, first_page: int) -> Document:
    """Give the pages from ``first_page`` on to a new document. The caller has checked the range and commits."""
    new = Document(
        batch_id=d.batch_id,
        company_id=d.company_id,
        original_name=d.original_name,
        stored_path=d.stored_path,
        sha256=d.sha256,
        size_bytes=d.size_bytes,
        file_kind=d.file_kind,
        page_count=d.page_count,
        page_hashes=d.page_hashes,
        page_from=first_page,
        page_to=d.page_to,
        part_index=d.part_index + 1,
        file_id=d.file_id,
        password_enc=d.password_enc,
        source=d.source,
        capture_session_id=d.capture_session_id,
        created_at=d.created_at,  # stays beside the first half in lists ordered by arrival
    )
    d.page_to = first_page - 1
    db.add(new)
    db.flush()
    _read_again(db, d)
    _read_again(db, new)
    db.flush()
    _renumber(db, d)
    return new


def join_documents(db: DbSession, settings: Settings, d: Document, other: Document, *, user: User) -> None:
    """Add the neighbouring ``other``'s pages to ``d`` and remove ``other``. The caller has checked both and commits."""
    starts = [x.page_from for x in (d, other) if x.page_from is not None]
    ends = [x.page_to for x in (d, other) if x.page_to is not None]
    delete_document(db, settings, other, user=user, reason=f"Pages joined to {d.id}", action="document.joined_away")
    d.page_from, d.page_to = min(starts), max(ends)
    _read_again(db, d)
    db.flush()
    _renumber(db, d)
