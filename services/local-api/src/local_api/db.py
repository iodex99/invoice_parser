"""Database models (SQLAlchemy 2). PostgreSQL in production; SQLite for development and single-PC installs."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any, ClassVar

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
    event,
    false,
)
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship, sessionmaker


def utcnow() -> datetime:
    return datetime.now(UTC)


def new_id() -> str:
    return uuid.uuid4().hex


class Base(DeclarativeBase):
    type_annotation_map: ClassVar[dict[Any, Any]] = {dict[str, Any]: JSON, list[Any]: JSON}


class User(Base):
    __tablename__ = "users"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    username: Mapped[str] = mapped_column(String(64), unique=True)
    display_name: Mapped[str] = mapped_column(String(128))
    role: Mapped[str] = mapped_column(String(16))  # firm_admin | reviewer | user
    password_hash: Mapped[str] = mapped_column(String(256))
    must_change_password: Mapped[bool] = mapped_column(Boolean, default=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    failed_attempts: Mapped[int] = mapped_column(Integer, default=0)
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    totp_secret_enc: Mapped[str | None] = mapped_column(String(512))
    totp_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    totp_last_step: Mapped[int | None] = mapped_column(Integer)  # last TOTP time step used: a code works once
    # set by a Firm Admin: the person must set up two-step sign-in before doing anything else, and cannot turn it off
    totp_required: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    recovery_codes: Mapped[list[Any]] = mapped_column(JSON, default=list)  # argon2 hashes, single use
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # set when a Firm Admin deletes an account that already has work recorded against it (batches, exports, phone
    # capture sessions): it stays for that history under its name, cannot sign in and is no longer listed
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Session(Base):
    __tablename__ = "sessions"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(8), default="session")  # session | mfa (pending second factor)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    client: Mapped[str | None] = mapped_column(String(128))
    user: Mapped[User] = relationship()


class Company(Base):
    __tablename__ = "companies"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(256))
    aliases: Mapped[list[Any]] = mapped_column(JSON, default=list)
    gstins: Mapped[list[Any]] = mapped_column(JSON, default=list)
    pans: Mapped[list[Any]] = mapped_column(JSON, default=list)
    state_code: Mapped[str | None] = mapped_column(String(2))
    ledger_mapping: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    settings: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    # what is kept from the client's TallyPrime exports (see ``tally_files``): master names, what its ledgers are for,
    # item units and GST rates, and when transactions were read; the bills themselves are in ``TallyBill``
    tally_masters: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    # masters created in the client's Tally after its file was read, added here by name (see ``company_masters``)
    added_masters: Mapped[list[Any] | None] = mapped_column(JSON)
    # booking settings a person chose on purpose (export "remember", a supplier's ledger in review), with the day:
    # reading Tally files again does not change them, it points out where the files differ (see ``tally_files``)
    decided: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    archived: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    version: Mapped[int] = mapped_column(Integer, default=1)
    __mapper_args__ = {"version_id_col": version}  # noqa: RUF012 - SQLAlchemy mapper configuration


class CompanyMember(Base):
    """Who may see and work on a client company. Firm Admins see every company and need no row here; everyone else
    sees only the companies they are listed for (see ``access``)."""

    __tablename__ = "company_members"
    company_id: Mapped[str] = mapped_column(ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    added_by: Mapped[str | None] = mapped_column(String(32))  # plain user id: never blocks removing that user
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (Index("ix_company_members_user", "user_id"),)


class TallyMasterImport(Base):
    """A TallyPrime masters file read for a company that is still being filled in; attached when it is saved.

    Kept for a day at most. ``created_by`` is a plain user id (no foreign key) so it never blocks removing a user.
    """

    __tablename__ = "tally_master_imports"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    created_by: Mapped[str] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    data: Mapped[dict[str, Any]] = mapped_column(JSON)


class TallyBill(Base):
    """A bill already in the client's Tally, from its transactions export: enough to notice it coming in again."""

    __tablename__ = "tally_bills"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    company_id: Mapped[str] = mapped_column(ForeignKey("companies.id", ondelete="CASCADE"))
    category: Mapped[str] = mapped_column(String(16))  # purchase | sales | credit_note | debit_note
    party: Mapped[str] = mapped_column(String(256))  # the party's ledger in Tally
    gstin: Mapped[str | None] = mapped_column(String(15))
    number: Mapped[str | None] = mapped_column(String(256))
    number_key: Mapped[str | None] = mapped_column(String(80))
    date: Mapped[str] = mapped_column(String(10))  # the bill's own date
    booked_on: Mapped[str] = mapped_column(String(10))  # the voucher's date
    amount: Mapped[str] = mapped_column(String(40))
    # how it was booked (voucher type, ledgers, stock, godowns, TDS, bill-wise): the company's ways are counted from
    # every bill read so far. None for bills read by versions before 0.6
    habit: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    __table_args__ = (
        Index("ix_tally_bills_number", "company_id", "number_key"),
        Index("ix_tally_bills_date", "company_id", "date"),
        # a party's past bills, looked up for every bill in review
        Index("ix_tally_bills_party", "company_id", "category", "party", "gstin"),
    )


class Batch(Base):
    __tablename__ = "batches"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    company_id: Mapped[str] = mapped_column(ForeignKey("companies.id"))
    name: Mapped[str] = mapped_column(String(256))
    status: Mapped[str] = mapped_column(String(16), default="open")  # open | paused | cancelled | done
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Document(Base):
    __tablename__ = "documents"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    batch_id: Mapped[str] = mapped_column(ForeignKey("batches.id"))
    company_id: Mapped[str] = mapped_column(ForeignKey("companies.id"))
    original_name: Mapped[str] = mapped_column(String(512))
    stored_path: Mapped[str] = mapped_column(String(1024))
    sha256: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    file_kind: Mapped[str | None] = mapped_column(String(16))
    page_count: Mapped[int | None] = mapped_column(Integer)
    part_index: Mapped[int] = mapped_column(Integer, default=0)  # nth invoice within a multi-invoice file
    page_from: Mapped[int | None] = mapped_column(Integer)
    page_to: Mapped[int | None] = mapped_column(Integer)
    # a reviewer split or joined pages: page_from..page_to are one invoice, and reading again must not divide them
    pages_fixed: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    # the same for every invoice of one uploaded file (the id of its first document); None before migration 0010
    file_id: Mapped[str | None] = mapped_column(String(32))
    # queued | processing | needs_review | auto_ready | blocked | approved | rejected | duplicate | excluded
    # | exported | failed | password_required | unsupported
    status: Mapped[str] = mapped_column(String(24), default="queued")
    password_enc: Mapped[str | None] = mapped_column(String(512))  # PDF open password, sealed with SecretBox
    status_reason: Mapped[str | None] = mapped_column(Text)
    extraction: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    classification: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    score: Mapped[float | None] = mapped_column(Float)
    route: Mapped[str | None] = mapped_column(String(16))
    page_hashes: Mapped[list[Any]] = mapped_column(JSON, default=list)
    duplicate_of: Mapped[str | None] = mapped_column(String(32))
    # the ledger a reviewer chose for this one purchase bill ("*": the purchase ledger); None: the company's rules
    book_ledger: Mapped[str | None] = mapped_column(String(256))
    duplicate_candidates: Mapped[list[Any]] = mapped_column(JSON, default=list)
    supplier_key: Mapped[str | None] = mapped_column(String(80))
    invoice_no_key: Mapped[str | None] = mapped_column(String(80))
    invoice_date: Mapped[str | None] = mapped_column(String(10))
    grand_total: Mapped[str | None] = mapped_column(String(24))
    processing_seconds: Mapped[float | None] = mapped_column(Float)
    engine_version: Mapped[str | None] = mapped_column(String(16))
    version: Mapped[int] = mapped_column(Integer, default=1)  # optimistic concurrency for review edits
    locked_by: Mapped[str | None] = mapped_column(String(32))  # soft review lock (user id)
    locked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reviewed_by: Mapped[str | None] = mapped_column(String(32))
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    exported_in: Mapped[str | None] = mapped_column(String(32))
    source: Mapped[str] = mapped_column(String(16), default="upload", server_default="upload")  # upload | phone
    capture_session_id: Mapped[str | None] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)

    __table_args__ = (
        Index("ix_documents_company_status", "company_id", "status"),
        Index("ix_documents_batch", "batch_id"),
        Index("ix_documents_sha", "sha256"),
        Index("ix_documents_file", "file_id"),
        Index("ix_documents_dupkey", "company_id", "supplier_key", "invoice_no_key"),
    )
    # every UPDATE checks and bumps ``version``: a stale writer gets StaleDataError instead of overwriting
    __mapper_args__ = {"version_id_col": version}  # noqa: RUF012 - SQLAlchemy mapper configuration


class Job(Base):
    """Persistent work queue: survives restarts; claimed atomically by worker processes."""

    __tablename__ = "jobs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    kind: Mapped[str] = mapped_column(String(16), default="extract")
    document_id: Mapped[str] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"))
    batch_id: Mapped[str] = mapped_column(String(32))
    state: Mapped[str] = mapped_column(String(12), default="queued")  # queued|running|done|failed|cancelled|paused
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    priority: Mapped[int] = mapped_column(Integer, default=100)
    claimed_by: Mapped[str | None] = mapped_column(String(64))
    claimed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (Index("ix_jobs_state_priority", "state", "priority", "id"),)


class Export(Base):
    __tablename__ = "exports"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    company_id: Mapped[str] = mapped_column(ForeignKey("companies.id"))
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    path: Mapped[str] = mapped_column(String(1024))
    sha256: Mapped[str] = mapped_column(String(64))
    exported_count: Mapped[int] = mapped_column(Integer)
    excluded_count: Mapped[int] = mapped_column(Integer)
    summary: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)


class CaptureSession(Base):
    """One QR code shown on the desktop for photographing paper invoices with a phone.

    The phone page's address carries a random token (stored here only as a hash). The encryption key travels in the
    address's fragment, which browsers never send over the network; it is kept here sealed with SecretBox so the
    server can open what the phone sends. A session ends when it is closed, after ``idle_minutes`` without use,
    or at ``expires_at``, whichever comes first.
    """

    __tablename__ = "capture_sessions"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    key_enc: Mapped[str] = mapped_column(String(512))
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    company_id: Mapped[str] = mapped_column(ForeignKey("companies.id"))
    batch_id: Mapped[str] = mapped_column(ForeignKey("batches.id"))
    status: Mapped[str] = mapped_column(String(16), default="open")  # open | closed | expired | locked
    closed_reason: Mapped[str | None] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    idle_minutes: Mapped[int] = mapped_column(Integer)
    last_activity_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    device_ip: Mapped[str | None] = mapped_column(String(64))  # the first phone to use the code; no other may
    last_seq: Mapped[int] = mapped_column(Integer, default=0)  # every phone request must count up: no replays
    failures: Mapped[int] = mapped_column(Integer, default=0)  # requests that failed to decrypt
    invoices: Mapped[int] = mapped_column(Integer, default=0)
    __table_args__ = (Index("ix_capture_sessions_user_status", "user_id", "status"),)


class CapturePage(Base):
    """A photo received from the phone, waiting to be sent on as a page of an invoice."""

    __tablename__ = "capture_pages"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    session_id: Mapped[str] = mapped_column(ForeignKey("capture_sessions.id", ondelete="CASCADE"))
    stored_path: Mapped[str] = mapped_column(String(1024))
    sha256: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    problems: Mapped[list[Any]] = mapped_column(JSON, default=list)  # advice on the photo: code, severity, message
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (Index("ix_capture_pages_session", "session_id"),)


class AuditLog(Base):
    """Append-only audit trail. Each row's hash covers the previous row's hash, so edits or deletions are
    detectable (see audit.verify_chain). Never stores passwords, tokens or document contents."""

    __tablename__ = "audit_log"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=False))  # naive UTC: hashes identically on every DB
    user_id: Mapped[str | None] = mapped_column(String(32))
    username: Mapped[str | None] = mapped_column(String(64))
    action: Mapped[str] = mapped_column(String(64))
    entity: Mapped[str | None] = mapped_column(String(32))
    entity_id: Mapped[str | None] = mapped_column(String(64))
    details: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    prev_hash: Mapped[str] = mapped_column(String(64))
    hash: Mapped[str] = mapped_column(String(64))


class LearningRule(Base):
    """Versioned, audited corrections the firm taught the system (e.g. supplier X's 'Bill No' label)."""

    __tablename__ = "learning_rules"
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    company_id: Mapped[str | None] = mapped_column(String(32))
    scope: Mapped[str] = mapped_column(String(16))  # supplier | company | firm
    scope_key: Mapped[str | None] = mapped_column(String(80))  # e.g. supplier GSTIN
    kind: Mapped[str] = mapped_column(String(32))  # ledger_for_supplier | stock_item_alias | gst_rate_for_item ...
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    version: Mapped[int] = mapped_column(Integer, default=1)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_by: Mapped[str] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (UniqueConstraint("company_id", "scope", "scope_key", "kind", "version"),)


def make_engine(url: str) -> Engine:
    if url.startswith("sqlite"):
        eng = create_engine(url, connect_args={"check_same_thread": False, "timeout": 30})

        @event.listens_for(eng, "connect")
        def _sqlite_pragmas(dbapi_conn: Any, _: Any) -> None:
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA journal_mode=WAL")
            cur.execute("PRAGMA foreign_keys=ON")
            cur.execute("PRAGMA synchronous=NORMAL")
            cur.close()

        return eng
    return create_engine(url, pool_pre_ping=True, pool_size=10, max_overflow=10)


def make_sessionmaker(engine: Engine) -> sessionmaker[Any]:
    return sessionmaker(bind=engine, expire_on_commit=False)
