"""Phone capture: photograph paper invoices with a phone and send them straight into a batch.

The desktop asks for a capture session and shows its QR code. The code opens a small page served by the firm's
own server on the office network (``capture_app``). Nothing goes through the internet or any cloud service.

Security, in short (the full account is in docs/PHONE_CAPTURE.md):

* Every QR code is new: a random 256-bit token in the address and a separate random 256-bit key. The token is
  stored only as a hash. The key travels in the address's fragment (after ``#``), which browsers never send, so
  it reaches the phone only through the camera.
* The phone encrypts everything it sends with that key (AES-256-GCM). Someone watching the office Wi-Fi sees
  neither the photos nor the key, and cannot send anything the server will accept.
* Every request carries a sequence number that must count up, inside the authenticated data: a recorded request
  cannot be replayed. The first phone to use a code is the only one that may use it.
* A code stops working at the end of the time the person chose when making it (at most ``capture_max_minutes``;
  without a choice, after ``capture_idle_minutes`` without use or ``capture_max_minutes`` in all), when the
  desktop closes it, when a new code is made, or after five requests that fail to decrypt.
* Someone with two-step sign-in on enters a fresh code from their authenticator before the QR code is shown.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import secrets
import shutil
import struct
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from invoice_engine.capture import PhotoCheck, UnreadablePhoto, check_photo, load_photo
from PIL import Image, ImageOps
from sqlalchemy import select, update
from sqlalchemy.orm import Session as DbSession

from . import audit
from .config import Settings
from .db import Batch, CapturePage, CaptureSession, Company, Document, User, utcnow
from .deps import AppState, aware
from .processing import UploadRejected, enqueue, store_upload
from .security import token_hash

KEY_BYTES = 32
NONCE_BYTES = 12
AAD_PREFIX = b"ip-capture-v1|"
MAX_FAILURES = 5
MAX_HEADER_BYTES = 4096
IST = ZoneInfo("Asia/Kolkata")


class CaptureError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


# ----------------------------------------------------------------------------------------- encoding and envelope
def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _aad(seq: int) -> bytes:
    return AAD_PREFIX + str(seq).encode()


def seal(key: bytes, seq: int, header: dict[str, Any], payload: bytes = b"", nonce: bytes | None = None) -> bytes:
    """What the phone sends: nonce || AES-GCM(len(header) as 4 bytes, big-endian || header JSON || payload).

    The server only opens envelopes; this is here so tests (and the phone page's own tests) share one definition.
    """
    head = json.dumps(header, separators=(",", ":")).encode()
    n = nonce if nonce is not None else secrets.token_bytes(NONCE_BYTES)
    return n + AESGCM(key).encrypt(n, struct.pack(">I", len(head)) + head + payload, _aad(seq))


def open_envelope(key: bytes, seq: int, body: bytes) -> tuple[dict[str, Any], bytes]:
    if len(body) < NONCE_BYTES + 16 + 4:
        raise CaptureError(400, "bad_envelope", "The request could not be read.")
    try:
        plain = AESGCM(key).decrypt(body[:NONCE_BYTES], body[NONCE_BYTES:], _aad(seq))
    except InvalidTag as e:
        raise CaptureError(400, "bad_envelope", "The request could not be read.") from e
    (size,) = struct.unpack(">I", plain[:4])
    if size > MAX_HEADER_BYTES or 4 + size > len(plain):
        raise CaptureError(400, "bad_envelope", "The request could not be read.")
    try:
        header = json.loads(plain[4 : 4 + size])
    except ValueError as e:
        raise CaptureError(400, "bad_envelope", "The request could not be read.") from e
    if not isinstance(header, dict):
        raise CaptureError(400, "bad_envelope", "The request could not be read.")
    return header, plain[4 + size :]


# ----------------------------------------------------------------------------------------- sessions
def capture_url(settings: Settings, token: str, key: bytes) -> str:
    base = settings.capture_url_base
    assert base is not None
    return f"{base}/c/{token}#k={b64url(key)}"


def _now() -> datetime:
    return utcnow()


def idle_deadline(s: CaptureSession) -> datetime:
    last = aware(s.last_activity_at)
    assert last is not None
    return last + timedelta(minutes=s.idle_minutes)


def ends_at(s: CaptureSession) -> datetime:
    """When the code stops working if nothing more happens."""
    exp = aware(s.expires_at)
    assert exp is not None
    return min(exp, idle_deadline(s))


def _session_dir(settings: Settings, s: CaptureSession) -> Path:
    return settings.capture_dir / s.id


def _end(db: DbSession, settings: Settings, s: CaptureSession, status: str, reason: str, user: User | None) -> None:
    s.status, s.closed_reason = status, reason
    for page in db.execute(select(CapturePage).where(CapturePage.session_id == s.id)).scalars():
        db.delete(page)
    shutil.rmtree(_session_dir(settings, s), ignore_errors=True)
    audit.record(
        db,
        "capture.session_ended",
        user=user,
        entity="capture_session",
        entity_id=s.id,
        details={"reason": reason, "invoices": s.invoices},
    )


def expire_if_due(db: DbSession, settings: Settings, s: CaptureSession, now: datetime | None = None) -> bool:
    """End an open session whose time is up. Returns True when the session is (now) no longer open."""
    if s.status != "open":
        return True
    now = now or _now()
    if now >= ends_at(s):
        exp = aware(s.expires_at)
        assert exp is not None
        _end(db, settings, s, "expired", "time_limit" if now >= exp else "idle", None)
        return True
    return False


def sweep(db: DbSession, settings: Settings) -> int:
    """End every open session whose time is up and delete the photos it left. Returns how many ended."""
    n = 0
    for s in db.execute(select(CaptureSession).where(CaptureSession.status == "open")).scalars().all():
        if expire_if_due(db, settings, s):
            n += 1
    # photos of sessions that ended while the service was stopped
    if settings.capture_dir.exists():
        open_ids = set(db.execute(select(CaptureSession.id).where(CaptureSession.status == "open")).scalars())
        for d in settings.capture_dir.iterdir():
            if d.is_dir() and d.name not in open_ids:
                shutil.rmtree(d, ignore_errors=True)
    return n


@dataclass
class Started:
    session: CaptureSession
    url: str


def start_session(
    db: DbSession,
    settings: Settings,
    box: Any,
    user: User,
    company: Company,
    batch: Batch,
    minutes: int | None = None,
) -> Started:
    """``minutes``: how long the code works, as the person chose (the caller keeps it within the server's limit).
    Without it, the server's idle and overall limits apply."""
    now = _now()
    for old in db.execute(
        select(CaptureSession).where(CaptureSession.user_id == user.id, CaptureSession.status == "open")
    ).scalars():
        _end(db, settings, old, "closed", "replaced", user)  # one code per person at a time
    token = secrets.token_urlsafe(32)
    key = secrets.token_bytes(KEY_BYTES)
    s = CaptureSession(
        token_hash=token_hash(token),
        key_enc=box.seal(b64url(key)),
        user_id=user.id,
        company_id=company.id,
        batch_id=batch.id,
        created_at=now,
        last_activity_at=now,
        idle_minutes=minutes or settings.capture_idle_minutes,
        expires_at=now + timedelta(minutes=minutes or settings.capture_max_minutes),
    )
    db.add(s)
    db.flush()
    audit.record(
        db,
        "capture.session_started",
        user=user,
        entity="capture_session",
        entity_id=s.id,
        details={"company_id": company.id, "batch_id": batch.id, "minutes": minutes or settings.capture_max_minutes},
    )
    return Started(s, capture_url(settings, token, key))


def close_session(db: DbSession, settings: Settings, s: CaptureSession, user: User | None, reason: str) -> None:
    if not expire_if_due(db, settings, s):
        _end(db, settings, s, "closed", reason, user)


def find_by_token(db: DbSession, token: str) -> CaptureSession | None:
    return db.execute(select(CaptureSession).where(CaptureSession.token_hash == token_hash(token))).scalar()


def pending_pages(db: DbSession, s: CaptureSession) -> list[CapturePage]:
    q = select(CapturePage).where(CapturePage.session_id == s.id).order_by(CapturePage.created_at, CapturePage.id)
    return list(db.execute(q).scalars())


# ----------------------------------------------------------------------------------------- phone requests
def authenticate(
    db: DbSession, state: AppState, s: CaptureSession, seq: int, body: bytes, client_ip: str
) -> tuple[dict[str, Any], bytes]:
    """Check and open one phone request. Commits the session's counters; raises CaptureError when refused."""
    settings = state.settings
    if expire_if_due(db, settings, s):
        db.commit()
        raise CaptureError(410, "ended", "This QR code has expired or was closed. Make a new one on the computer.")
    if s.device_ip is not None and s.device_ip != client_ip:
        raise CaptureError(403, "other_phone", "This QR code is already in use on another phone.")
    if seq <= s.last_seq:
        raise CaptureError(409, "replayed", "This request was already received.")
    sealed_key = state.box.open(s.key_enc)
    if sealed_key is None:  # the server's secrets key changed (restored elsewhere): the code cannot be used
        _end(db, settings, s, "closed", "key_unavailable", None)
        db.commit()
        raise CaptureError(410, "ended", "This QR code can no longer be used. Make a new one on the computer.")
    key = unb64url(sealed_key)
    try:
        header, payload = open_envelope(key, seq, body)
    except CaptureError:
        s.failures += 1
        if s.failures >= MAX_FAILURES:
            _end(db, settings, s, "locked", "failed_requests", None)
        db.commit()
        raise
    # count up atomically: of two requests with the same number, only one gets through
    moved = db.execute(
        update(CaptureSession)
        .where(CaptureSession.id == s.id, CaptureSession.last_seq < seq)
        .values(last_seq=seq, last_activity_at=_now())
        .execution_options(synchronize_session=False)
    )
    if moved.rowcount != 1:  # type: ignore[attr-defined]
        db.rollback()
        raise CaptureError(409, "replayed", "This request was already received.")
    db.refresh(s)
    if s.device_ip is None:
        s.device_ip = client_ip
        user = db.get(User, s.user_id)
        audit.record(
            db,
            "capture.phone_connected",
            user=user,
            entity="capture_session",
            entity_id=s.id,
            details={"ip": client_ip},
        )
    db.commit()
    return header, payload


@dataclass
class PageResult:
    page: CapturePage
    check: PhotoCheck


def add_page(db: DbSession, settings: Settings, s: CaptureSession, data: bytes) -> PageResult:
    if len(pending_pages(db, s)) >= settings.capture_max_pages:
        raise CaptureError(
            409, "too_many_pages", f"An invoice can have at most {settings.capture_max_pages} pages. Send this one."
        )
    try:
        gray = load_photo(data)
    except UnreadablePhoto as e:
        raise CaptureError(415, "not_a_photo", str(e)) from e
    check = check_photo(gray)
    digest = hashlib.sha256(data).hexdigest()
    folder = _session_dir(settings, s)
    folder.mkdir(parents=True, exist_ok=True)
    ext = ".png" if data[:8] == b"\x89PNG\r\n\x1a\n" else ".jpg"
    page = CapturePage(
        session_id=s.id,
        stored_path="",
        sha256=digest,
        size_bytes=len(data),
        width=check.width,
        height=check.height,
        problems=[{"code": p.code, "severity": p.severity.value, "message": p.message} for p in check.problems],
    )
    db.add(page)
    db.flush()
    path = folder / f"{page.id}{ext}"
    path.write_bytes(data)
    page.stored_path = str(path)
    db.commit()
    return PageResult(page, check)


def delete_page(db: DbSession, s: CaptureSession, page_id: str) -> None:
    page = db.get(CapturePage, page_id)
    if page is None or page.session_id != s.id:
        raise CaptureError(404, "no_such_page", "That photo is no longer here.")
    Path(page.stored_path).unlink(missing_ok=True)
    db.delete(page)
    db.commit()


def _combine(paths: list[Path]) -> tuple[bytes, str]:
    """One photo is kept exactly as the phone sent it. Several become one multi-page TIFF, in order."""
    if len(paths) == 1:
        return paths[0].read_bytes(), paths[0].suffix
    frames = []
    for p in paths:
        with Image.open(p) as im:
            frames.append((ImageOps.exif_transpose(im) or im).convert("RGB"))
    buf = io.BytesIO()
    frames[0].save(buf, format="TIFF", save_all=True, append_images=frames[1:], compression="jpeg", quality=95)
    return buf.getvalue(), ".tif"


def finish_invoice(db: DbSession, state: AppState, s: CaptureSession, page_ids: list[str]) -> Document:
    """Turn the photos the phone lists, in that order, into one document in the session's batch."""
    settings = state.settings
    if s.invoices >= settings.capture_max_invoices:
        raise CaptureError(409, "session_full", "This QR code has taken as many invoices as it can. Make a new one.")
    pages = {p.id: p for p in pending_pages(db, s)}
    if not page_ids or len(set(page_ids)) != len(page_ids) or any(i not in pages for i in page_ids):
        raise CaptureError(409, "pages_changed", "The photos for this invoice are not all here. Take them again.")
    batch = db.get(Batch, s.batch_id)
    if batch is None or batch.status in ("cancelled", "done"):
        raise CaptureError(409, "batch_closed", "This upload was stopped on the computer. Make a new QR code.")
    data, _ = _combine([Path(pages[i].stored_path) for i in page_ids])
    try:
        path, digest, size, kind = store_upload(
            settings, s.company_id, io.BytesIO(data), settings.max_upload_mb * 1024 * 1024
        )
    except UploadRejected as e:
        raise CaptureError(413, "rejected", str(e)) from e
    s.invoices += 1
    stamp = datetime.now(IST).strftime("%d-%m-%Y %H:%M")
    n = len(page_ids)
    doc = Document(
        batch_id=s.batch_id,
        company_id=s.company_id,
        original_name=f"Phone photo {stamp} #{s.invoices}" + (f" ({n} pages)" if n > 1 else ""),
        stored_path=str(path),
        sha256=digest,
        size_bytes=size,
        file_kind=kind.value,
        source="phone",
        capture_session_id=s.id,
    )
    db.add(doc)
    db.flush()
    enqueue(db, doc)
    for i in page_ids:
        Path(pages[i].stored_path).unlink(missing_ok=True)
        db.delete(pages[i])
    audit.record(
        db,
        "capture.invoice_received",
        user=db.get(User, s.user_id),
        entity="document",
        entity_id=doc.id,
        details={"capture_session_id": s.id, "batch_id": s.batch_id, "pages": n},
    )
    db.commit()
    return doc
