"""Document storage, the persistent job queue, extraction processing and review edits."""

from __future__ import annotations

import hashlib
import logging
import os
import re
import socket
import tempfile
from collections.abc import Iterable
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, BinaryIO

from invoice_engine import __version__ as ENGINE_VERSION
from invoice_engine.classify import Classification, CompanyProfile, VoucherCategory, classify
from invoice_engine.confidence import Route, score_document
from invoice_engine.dates import parse_date
from invoice_engine.duplicates import Fingerprint, find_duplicates, invoice_no_key, supplier_key
from invoice_engine.filesafety import FileKind, SafetyStatus, sniff
from invoice_engine.models import DocumentType, ExtractedInvoice, FieldStatus, Issue, LineItem
from invoice_engine.numbers import parse_amount
from invoice_engine.pipeline import PipelineOptions, process_file
from invoice_engine.validate import validate_invoice
from sqlalchemy import and_, or_, select, update
from sqlalchemy.orm import Session as DbSession
from tally_templates.masters import RATE_MISMATCH, rate_mismatches
from tally_templates.vouchers import LedgerMapping, build_voucher, party_ledger

from .company_memory import LEDGER_GONE, UNUSUAL_TOTAL, gone_names, ledger_gone, party_bills, unusual_total
from .config import Settings
from .db import Batch, Company, Document, Job, utcnow
from .security import SecretBox
from .tally_files import IN_TALLY, find_bill, in_tally_issue

log = logging.getLogger(__name__)

ALLOWED_KINDS = {FileKind.PDF, FileKind.PNG, FileKind.JPEG, FileKind.TIFF, FileKind.BMP, FileKind.WEBP}
_EXT = {
    FileKind.PDF: ".pdf",
    FileKind.PNG: ".png",
    FileKind.JPEG: ".jpg",
    FileKind.TIFF: ".tif",
    FileKind.BMP: ".bmp",
    FileKind.WEBP: ".webp",
}


class UploadRejected(ValueError):
    pass


def safe_display_name(name: str) -> str:
    """The original file name, for display only: path components, control characters and bidirectional overrides
    (which can make ``invoice\\u202efdp.exe`` look like ``invoiceexe.pdf``) removed. Joiners used by Indic
    scripts are kept."""
    base = re.split(r"[\\/]", name or "")[-1]
    base = re.sub(r"[\x00-\x1f\x7f-\x9f‪-‮⁦-⁩]", "", base).strip()
    return base[:255] or "unnamed"


# A PDF header may start anywhere in the first 1024 bytes (as PDF readers and the engine's sniffing accept).
_SNIFF_BYTES = 1024


def store_upload(
    settings: Settings, company_id: str, stream: BinaryIO, max_bytes: int
) -> tuple[Path, str, int, FileKind]:
    """Stream an upload into the content-addressed store. The file type comes from its content, never its name."""
    settings.documents_dir.mkdir(parents=True, exist_ok=True)
    h = hashlib.sha256()
    size = 0
    fd, tmp_name = tempfile.mkstemp(dir=settings.documents_dir, prefix=".upload-")
    head = b""
    try:
        with os.fdopen(fd, "wb") as out:
            while chunk := stream.read(1 << 20):
                size += len(chunk)
                if size > max_bytes:
                    raise UploadRejected(f"File is larger than {max_bytes // (1 << 20)} MB.")
                if len(head) < _SNIFF_BYTES:
                    head += chunk[: _SNIFF_BYTES - len(head)]
                h.update(chunk)
                out.write(chunk)
        kind = sniff(head)
        if kind not in ALLOWED_KINDS:
            raise UploadRejected("Only PDF and image files (PNG, JPEG, TIFF, BMP, WebP) can be processed.")
        digest = h.hexdigest()
        dest = settings.documents_dir / company_id / digest[:2] / f"{digest}{_EXT[kind]}"
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            Path(tmp_name).unlink()
        else:
            os.replace(tmp_name, dest)
        return dest, digest, size, kind
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise


def enqueue(db: DbSession, doc: Document, priority: int = 100) -> Job:
    job = Job(document_id=doc.id, batch_id=doc.batch_id, priority=priority)
    db.add(job)
    return job


# ------------------------------------------------------------------------------------------ queue
WORKER_ID = f"{socket.gethostname()}:{os.getpid()}"
STALE_AFTER = timedelta(minutes=10)


def claim_next_job(db: DbSession, worker_id: str = WORKER_ID) -> Job | None:
    """Atomically claim the next queued job. Works on PostgreSQL (row lock skip) and SQLite (conditional update)."""
    paused_batches = select(Batch.id).where(Batch.status.in_(("paused", "cancelled")))
    candidate = db.execute(
        select(Job.id)
        .where(Job.state == "queued", Job.batch_id.not_in(paused_batches))
        .order_by(Job.priority, Job.id)
        .limit(1)
    ).scalar()
    if candidate is None:
        return None
    now = utcnow()
    res = db.execute(
        update(Job)
        .where(Job.id == candidate, Job.state == "queued")
        .values(state="running", claimed_by=worker_id, claimed_at=now, heartbeat_at=now, attempts=Job.attempts + 1)
    )
    db.commit()
    if res.rowcount != 1:  # type: ignore[attr-defined]
        return None  # another worker won the race
    return db.get(Job, candidate)


def requeue_stale_jobs(db: DbSession) -> int:
    """Jobs whose worker died (no heartbeat) go back to the queue; they are idempotent."""
    cutoff = utcnow() - STALE_AFTER
    res = db.execute(
        update(Job)
        .where(Job.state == "running", or_(Job.heartbeat_at.is_(None), Job.heartbeat_at < cutoff))
        .values(state="queued")
    )
    db.commit()
    return int(res.rowcount or 0)  # type: ignore[attr-defined]


def company_profile(c: Company) -> CompanyProfile:
    received = c.settings.get("received_credit_note_as", "debit_note")
    return CompanyProfile(
        name=c.name,
        gstins=list(c.gstins),
        aliases=list(c.aliases),
        pans=list(c.pans),
        state_code=c.state_code,
        received_credit_note_as=VoucherCategory(received),
    )


def classification_dict(cls: Classification, override: str | None = None) -> dict[str, Any]:
    return {
        "category": override or (cls.category.value if cls.category else None),
        "detected_category": cls.category.value if cls.category else None,
        "override_category": override,
        "perspective": cls.perspective.value if cls.perspective else None,
        "confidence": cls.confidence,
        "evidence": cls.evidence,
        "needs_review": cls.needs_review,
        "reason": cls.reason,
        "suggested_category": cls.suggested_category.value if cls.suggested_category else None,
    }


def effective_classification(inv: ExtractedInvoice, company: Company, override: str | None) -> Classification:
    """Classify, then apply a reviewer's voucher-type decision. A decision needs a known perspective: if the
    company cannot be found on the document, the party details must be corrected first."""
    cls = classify(inv, company_profile(company))
    if override and cls.perspective is not None:
        cls.category = VoucherCategory(override)
        cls.needs_review = False
        cls.reason = None
        cls.evidence = [*cls.evidence, f"voucher type set by a reviewer: {override}"]
    return cls


def _fingerprint(doc: Document) -> Fingerprint:
    first = doc.page_from or 0
    page_hash = doc.page_hashes[first] if doc.page_hashes and len(doc.page_hashes) > first else None
    return Fingerprint(
        doc_id=doc.id,
        company_id=doc.company_id,
        sha256=doc.sha256,
        first_page_hash=page_hash if doc.part_index == 0 else None,
        supplier_key=doc.supplier_key,
        invoice_no_key=doc.invoice_no_key,
        invoice_date=date.fromisoformat(doc.invoice_date) if doc.invoice_date else None,
        grand_total=Decimal(doc.grand_total) if doc.grand_total else None,
        # Invoices of one file share its SHA-256. The page each starts on tells them apart, also when a reviewer has
        # split or joined pages in one upload and not in the other.
        part_index=first,
    )


def _duplicate_candidates(db: DbSession, doc: Document) -> list[Document]:
    conds = [Document.sha256 == doc.sha256]
    if doc.supplier_key and doc.invoice_no_key:
        conds.append(and_(Document.supplier_key == doc.supplier_key, Document.invoice_no_key == doc.invoice_no_key))
    q = select(Document).where(
        Document.company_id == doc.company_id,
        Document.id != doc.id,
        or_(*conds),
        Document.status.not_in(("rejected", "duplicate", "failed")),
    )
    found = list(db.execute(q.limit(50)).scalars())
    if doc.part_index == 0 and doc.page_hashes:
        recent = db.execute(
            select(Document)
            .where(
                Document.company_id == doc.company_id,
                Document.id != doc.id,
                Document.part_index == 0,
                Document.status.not_in(("rejected", "duplicate", "failed")),
            )
            .order_by(Document.created_at.desc())
            .limit(2000)
        ).scalars()
        found.extend(d for d in recent if d not in found)
    return found


_KEY_LEN = 80  # Document.supplier_key / invoice_no_key: String(80)
_TOTAL_LEN = 24  # Document.grand_total: String(24)


def check_tally_rates(inv: ExtractedInvoice, company: Company) -> None:
    """Warn where a line's GST rate differs from the rate in the company's imported Tally stock masters.

    Runs on every evaluation, so the previous warnings go first: an edit, or masters imported again, clears them."""
    inv.issues = [i for i in inv.issues if i.code != RATE_MISMATCH]
    rates = (company.tally_masters or {}).get("gst_rates")
    if not isinstance(rates, dict):
        return
    mapping = LedgerMapping.model_validate(company.ledger_mapping or {})
    inv.issues.extend(rate_mismatches(inv, rates, mapping.stock_item_by_description))


# refusals of the export that the reader's own checks do not already raise (a missing date, total or party is one)
_REFUSALS_TO_SHOW = {"unknown_rate", "mixed_tax", "unbalanced", "missing_taxable"}
EXPORT_REFUSED = "export_refused"


def check_voucher(inv: ExtractedInvoice, cls: Classification, company: Company) -> None:
    """Build the bill's voucher as the export will, and raise here what would make the export leave it out, so a bill
    that is approved can be exported. Runs on every evaluation: an edit clears what it fixes."""
    inv.issues = [i for i in inv.issues if i.code != EXPORT_REFUSED]
    if cls.category is None:
        return  # the voucher type is asked about first
    mapping = LedgerMapping.model_validate(company.ledger_mapping or {})
    try:
        result = build_voucher(inv, cls, mapping, company_state_code=company.state_code)
    except (ArithmeticError, ValueError):
        return  # values out of all proportion: the reader's own checks flag them
    if result.voucher is not None:
        return
    for b in result.issues:
        if b.severity != "error" or b.code not in _REFUSALS_TO_SHOW:
            continue
        fields = ["totals.cgst", "totals.sgst", "totals.igst"] if b.code == "mixed_tax" else ["totals.taxable_amount"]
        if b.code == "unknown_rate":
            fields = [f"items.{n}.gst_rate" for n, it in enumerate(inv.items) if it.index in b.lines]
        inv.issues.append(Issue(code=EXPORT_REFUSED, severity="error", message=b.message, fields=fields))


def evaluate_document(db: DbSession, doc: Document, inv: ExtractedInvoice, company: Company) -> None:
    """Classify, score and duplicate-check one extracted invoice and set the document's status."""
    check_tally_rates(inv, company)
    cls = effective_classification(inv, company, (doc.classification or {}).get("override_category"))
    check_voucher(inv, cls, company)
    # looked up afresh each time, like the rates
    inv.issues = [i for i in inv.issues if i.code not in (IN_TALLY, UNUSUAL_TOTAL, LEDGER_GONE)]
    mapping = LedgerMapping.model_validate(company.ledger_mapping or {})
    booked = find_bill(db, company, inv, cls, mapping)
    far_out = None if booked else _far_out(db, company, inv, cls, mapping)
    if booked:
        inv.issues.append(in_tally_issue(booked))
    elif far_out:
        inv.issues.append(far_out)
    gone = _gone(doc, inv, cls, company, mapping)
    if gone:
        inv.issues.append(gone)
    override = (doc.classification or {}).get("override_category") if cls.perspective else None
    doc.classification = classification_dict(cls, override)
    sc = score_document(inv)
    doc.score, doc.route = sc.score, sc.route.value
    doc.extraction = inv.model_dump(mode="json")
    # The summary columns below are search / sort / duplicate aids sized for real invoices (PostgreSQL enforces
    # the sizes). Keys are cut to fit; a total that does not fit is left out of the summary. The extraction
    # itself keeps every value unchanged.
    sk = supplier_key(inv.supplier.gstin.effective, inv.supplier.legal_name.effective)
    doc.supplier_key = sk[:_KEY_LEN] if sk else None
    ik = invoice_no_key(inv.document.invoice_number.effective)
    doc.invoice_no_key = ik[:_KEY_LEN] if ik else None
    d = inv.document.invoice_date.effective
    doc.invoice_date = d.isoformat() if d else None
    g = inv.totals.grand_total.effective
    gs = str(g) if g is not None and g.is_finite() else None
    doc.grand_total = gs if gs is not None and len(gs) <= _TOTAL_LEN else None
    dups = find_duplicates(_fingerprint(doc), [_fingerprint(c) for c in _duplicate_candidates(db, doc)])
    doc.duplicate_candidates = [
        {"kind": m.kind.value, "document_id": m.other_id, "score": m.score, "detail": m.detail} for m in dups
    ]
    reasons = list(sc.reasons)
    if doc.status in ("approved", "exported", "rejected", "duplicate", "excluded"):
        return  # never silently move a decided document
    category = cls.category.value if cls.category else None
    if category is None:
        doc.status, doc.status_reason = "needs_review", cls.reason or "Voucher type not decided."
    elif sc.route == Route.BLOCKED:
        doc.status, doc.status_reason = "blocked", "; ".join(reasons[:3])
    elif dups:
        doc.status, doc.status_reason = "needs_review", f"Possible duplicate: {dups[0].detail}"
    elif booked:
        doc.status, doc.status_reason = "needs_review", in_tally_issue(booked).message
    elif far_out:
        doc.status, doc.status_reason = "needs_review", far_out.message
    elif gone:
        doc.status, doc.status_reason = "needs_review", gone.message
    elif sc.route == Route.AUTO_READY and not cls.needs_review:
        doc.status, doc.status_reason = "auto_ready", None
    else:
        doc.status, doc.status_reason = "needs_review", "; ".join(reasons[:3]) or (cls.reason or None)


def _gone(
    doc: Document, inv: ExtractedInvoice, cls: Classification, company: Company, mapping: LedgerMapping
) -> Issue | None:
    """The bill would be booked with a ledger, voucher type or godown the client's Tally no longer has."""
    if cls.category is None or not gone_names(company):
        return None
    try:
        built = build_voucher(inv, cls, mapping, company_state_code=company.state_code, book_ledger=doc.book_ledger)
    except (ArithmeticError, ValueError):
        return None
    return ledger_gone(company, built.voucher)


def _far_out(
    db: DbSession, company: Company, inv: ExtractedInvoice, cls: Classification, mapping: LedgerMapping
) -> Issue | None:
    """A total far above every bill of the same party in the client's Tally."""
    party, total = cls.counterparty, inv.totals.grand_total.effective
    if cls.category is None or party is None or total is None or not (company.tally_masters or {}).get("transactions"):
        return None
    ledger = party_ledger(party, mapping)
    day = inv.document.invoice_date.effective
    rows = party_bills(db, company, cls.category.value, ledger, party.gstin.effective, day)
    return unusual_total(rows, Decimal(total))


def recheck_open_documents(db: DbSession, company: Company) -> int:
    """Look up the documents still waiting for a decision among bills just read from Tally. Returns how many are there."""
    mapping = LedgerMapping.model_validate(company.ledger_mapping or {})
    q = select(Document).where(Document.company_id == company.id, Document.status.in_(("needs_review", "auto_ready")))
    found = 0
    for doc in db.execute(q).scalars():
        if not doc.extraction:
            continue
        inv = load_invoice(doc)
        cls = effective_classification(inv, company, (doc.classification or {}).get("override_category"))
        booked = find_bill(db, company, inv, cls, mapping)
        held = any(i.code == LEDGER_GONE for i in inv.issues)  # and may be fine now
        if booked or held or _gone(doc, inv, cls, company, mapping) or _far_out(db, company, inv, cls, mapping):
            evaluate_document(db, doc, inv, company)
        found += bool(booked)
    return found


def process_job(db: DbSession, job: Job, settings: Settings, engine: Any = None, box: SecretBox | None = None) -> None:
    doc = db.get(Document, job.document_id)
    if doc is None:
        job.state, job.finished_at = "done", utcnow()
        db.commit()
        return
    company = db.get(Company, doc.company_id)
    assert company is not None
    doc.status = "processing"
    db.commit()
    try:
        password = box.open(doc.password_enc) if (box and doc.password_enc) else None
        fixed = None
        if doc.pages_fixed and doc.page_from is not None and doc.page_to is not None:
            fixed = (doc.page_from, doc.page_to)
        res = process_file(
            Path(doc.stored_path), password=password, options=PipelineOptions(), engine=engine, invoice_pages=fixed
        )
    except Exception as e:  # unexpected engine failure: retry, then fail visibly
        log.exception("processing failed for document %s", doc.id)
        if job.attempts >= settings.job_max_attempts:
            job.state, job.error, job.finished_at = "failed", type(e).__name__, utcnow()
            doc.status, doc.status_reason = "failed", "The file could not be processed. Retry or enter it manually."
        else:
            job.state = "queued"
            doc.status = "queued"
        db.commit()
        return
    insp = res.inspection
    doc.file_kind = insp.kind.value
    doc.page_count = insp.page_count
    if fixed is None:
        doc.page_hashes = res.page_hashes  # a fixed document keeps those of the whole file
        doc.file_id = doc.id
    doc.engine_version = ENGINE_VERSION
    doc.processing_seconds = round(res.seconds, 3)
    if not insp.processable:
        status_map = {
            SafetyStatus.PASSWORD_REQUIRED: "password_required",
            SafetyStatus.WRONG_PASSWORD: "password_required",
        }
        doc.status = status_map.get(insp.status, "unsupported")
        doc.status_reason = insp.detail or "; ".join(insp.warnings) or insp.status.value
    elif not res.invoices:
        doc.status, doc.status_reason = "needs_review", "No invoice content was found."
    else:
        from .learning import apply_rules

        for i, inv in enumerate(res.invoices):
            if apply_rules(db, inv, company.id):
                validate_invoice(inv)  # learned values change what reconciles
            target = (
                doc
                if i == 0
                else Document(
                    batch_id=doc.batch_id,
                    company_id=doc.company_id,
                    original_name=doc.original_name,
                    stored_path=doc.stored_path,
                    sha256=doc.sha256,
                    size_bytes=doc.size_bytes,
                    file_kind=doc.file_kind,
                    page_count=doc.page_count,
                    part_index=i,
                    file_id=doc.file_id,
                    page_hashes=doc.page_hashes,
                    engine_version=ENGINE_VERSION,
                    status="processing",
                    password_enc=doc.password_enc,
                )
            )
            target.page_from, target.page_to = inv.page_range
            if i:
                db.add(target)
                db.flush()
            evaluate_document(db, target, inv, company)
    job.state, job.finished_at, job.error = "done", utcnow(), None
    db.commit()


def run_worker_once(db: DbSession, settings: Settings, engine: Any = None, box: SecretBox | None = None) -> bool:
    job = claim_next_job(db)
    if job is None:
        return False
    process_job(db, job, settings, engine, box)
    return True


# ------------------------------------------------------------------------------------------ review edits
class EditError(ValueError):
    pass


# Reviewer-typed numbers: Indian or plain digits only. Decimal() alone would also take "NaN", "Infinity", "1e9"
# and "1_000"; non-finite values break validation and every later load of the document.
_PLAIN_NUMBER = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)")
MAX_INTEGER_DIGITS = 15  # 10^15 rupees: far beyond any invoice, and the total still fits its column
MAX_DECIMALS = 6  # rates and quantities; amounts use two


def _parse_number(path: str, raw: Any) -> Decimal:
    if isinstance(raw, bool) or not isinstance(raw, str | int | float | Decimal):
        raise EditError(f"{path}: not a number")
    text = str(raw).strip()
    v: Decimal | None = parse_amount(text)
    if v is None and _PLAIN_NUMBER.fullmatch(text):
        try:
            v = Decimal(text)
        except InvalidOperation:
            v = None
    if v is None or not v.is_finite():
        raise EditError(f"{path}: not a number")
    exponent = v.as_tuple().exponent
    if not isinstance(exponent, int) or -exponent > MAX_DECIMALS:
        raise EditError(f"{path}: use at most {MAX_DECIMALS} decimal places")
    if abs(v) >= Decimal(10) ** MAX_INTEGER_DIGITS:
        raise EditError(f"{path}: the number is too large")
    return v


def _parse_value(path: str, raw: Any) -> Any:
    if raw is None or raw == "":
        return None
    leaf = path.rsplit(".", 1)[-1]
    if leaf in {"invoice_date", "due_date", "po_date", "ack_date", "original_invoice_date"}:
        d = parse_date(str(raw)) if not isinstance(raw, date) else raw
        if d is None:
            try:
                d = date.fromisoformat(str(raw))
            except ValueError as e:
                raise EditError(f"{path}: not a date") from e
        return d
    if leaf == "document_type":
        try:
            return DocumentType(str(raw))
        except ValueError as e:
            raise EditError(f"{path}: unknown document type") from e
    numeric = {
        "quantity",
        "rate",
        "gross_amount",
        "discount",
        "taxable_value",
        "gst_rate",
        "cgst",
        "sgst",
        "utgst",
        "igst",
        "cess",
        "line_total",
        "subtotal",
        "total_discount",
        "taxable_amount",
        "freight",
        "packing",
        "other_charges",
        "tds",
        "tcs",
        "round_off",
        "grand_total",
        "exchange_rate",
    }
    if leaf in numeric:
        return _parse_number(path, raw)
    if leaf in {"reverse_charge", "cancelled"}:
        word = str(raw).strip().lower()
        if word in {"1", "true", "yes", "y"}:
            return True
        if word in {"0", "false", "no", "n"}:
            return False
        raise EditError(f"{path}: answer yes or no")
    s = str(raw).strip()
    if leaf == "gstin":
        s = s.upper().replace(" ", "")
    return s[:500]


_ALLOWED_ROOTS = ("document.", "supplier.", "buyer.", "consignee.", "totals.", "items.")


def apply_edits(inv: ExtractedInvoice, changes: dict[str, Any]) -> list[str]:
    """Apply reviewer corrections as user values (the extracted value and its evidence are kept)."""
    touched = []
    for path, raw in changes.items():
        if not path.startswith(_ALLOWED_ROOTS) or ".." in path:
            raise EditError(f"field {path!r} cannot be edited")
        parts = path.split(".")
        obj: Any = inv
        for p in parts[:-1]:
            if p.isdigit():
                idx = int(p)
                if not isinstance(obj, list) or idx >= len(obj):
                    raise EditError(f"{path}: no such item")
                obj = obj[idx]
            elif hasattr(obj, p):
                obj = getattr(obj, p)
            else:
                raise EditError(f"unknown field {path!r}")
        if isinstance(obj, LineItem) and obj.removed:
            raise EditError(f"line {obj.index} was removed; restore it before changing it")
        leaf = parts[-1]
        if leaf == "address_lines":
            if not isinstance(raw, list):
                raise EditError("address_lines must be a list")
            obj.address_lines = [str(x)[:200] for x in raw][:8]
            touched.append(path)
            continue
        f = getattr(obj, leaf, None)
        if f is None or not hasattr(f, "user_value"):
            raise EditError(f"unknown field {path!r}")
        f.user_value = _parse_value(path, raw)
        if f.user_value is not None:
            f.status = FieldStatus.CORRECTED
        touched.append(path)
    return touched


MAX_LINES = 500


def apply_item_ops(inv: ExtractedInvoice, *, add: int, remove: list[int], restore: list[int]) -> dict[str, Any]:
    """Add empty lines, or remove / restore lines by position. Nothing is deleted: a removed line keeps its values
    and evidence and can be restored. Returns what changed, for the audit record."""
    if add and len(inv.items) + add > MAX_LINES:
        raise EditError(f"an invoice can have at most {MAX_LINES} lines")
    if set(remove) & set(restore):
        raise EditError("a line cannot be removed and restored at once")
    for pos in [*remove, *restore]:
        if not 0 <= pos < len(inv.items):
            raise EditError(f"no line at position {pos}")
    out: dict[str, Any] = {}
    removed = [pos for pos in sorted(set(remove)) if not inv.items[pos].removed]
    restored = [pos for pos in sorted(set(restore)) if inv.items[pos].removed]
    for pos in removed:
        inv.items[pos].removed = True
    for pos in restored:
        inv.items[pos].removed = False
    if add:
        start = max((it.index for it in inv.items), default=0)
        inv.items.extend(LineItem(index=start + k + 1, added_by_user=True) for k in range(add))
        out["lines_added"] = add
    if removed:
        out["lines_removed"] = [inv.items[p].index for p in removed]
    if restored:
        out["lines_restored"] = [inv.items[p].index for p in restored]
    return out


def revalidate(inv: ExtractedInvoice) -> None:
    validate_invoice(inv)


def load_invoice(doc: Document) -> ExtractedInvoice:
    if not doc.extraction:
        raise EditError("document has no extraction yet")
    return ExtractedInvoice.model_validate(doc.extraction)


def iter_exportable(
    db: DbSession, company_id: str, *, date_from: date | None, date_to: date | None
) -> Iterable[Document]:
    q = select(Document).where(Document.company_id == company_id, Document.status == "approved")
    for d in db.execute(q.order_by(Document.invoice_date, Document.id)).scalars():
        if date_from and d.invoice_date and d.invoice_date < date_from.isoformat():
            continue
        if date_to and d.invoice_date and d.invoice_date > date_to.isoformat():
            continue
        yield d
