"""Authentication primitives: Argon2id passwords, opaque session tokens, TOTP, recovery codes, roles."""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time
from datetime import datetime, timedelta
from enum import StrEnum
from pathlib import Path

import pyotp
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError
from cryptography.fernet import Fernet, InvalidToken

# OWASP-recommended Argon2id parameters (m=64 MiB, t=3, p=4)
_hasher = PasswordHasher(time_cost=3, memory_cost=64 * 1024, parallelism=4, hash_len=32, salt_len=16)


class Role(StrEnum):
    FIRM_ADMIN = "firm_admin"
    REVIEWER = "reviewer"
    USER = "user"


class Perm(StrEnum):
    MANAGE_USERS = "manage_users"
    MANAGE_COMPANIES = "manage_companies"
    MANAGE_SETTINGS = "manage_settings"
    VIEW_AUDIT = "view_audit"
    UPLOAD = "upload"
    REVIEW = "review"
    APPROVE = "approve"
    EXPORT = "export"
    BACKUP = "backup"
    VIEW = "view"


# Staff (User) do the daily work end to end: upload, review, approve, export to Tally and keep client companies up to
# date. Only running the installation is kept to the Firm Admin: users, licence, settings, backups and the audit
# log. Reviewer is kept for accounts made before the two roles were merged; it has the same permissions as User.
_DAILY_WORK = {Perm.UPLOAD, Perm.REVIEW, Perm.APPROVE, Perm.EXPORT, Perm.VIEW, Perm.MANAGE_COMPANIES}
ROLE_PERMS: dict[Role, set[Perm]] = {
    Role.FIRM_ADMIN: set(Perm),
    Role.REVIEWER: set(_DAILY_WORK),
    Role.USER: set(_DAILY_WORK),
}

MIN_PASSWORD_LENGTH = 10


def password_problems(password: str, username: str = "") -> list[str]:
    problems = []
    if len(password) < MIN_PASSWORD_LENGTH:
        problems.append(f"Use at least {MIN_PASSWORD_LENGTH} characters.")
    if username and username.lower() in password.lower():
        problems.append("Do not include the username.")
    if len(set(password)) < 5:
        problems.append("Use a less repetitive password.")
    return problems


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(stored_hash: str, password: str) -> bool:
    try:
        return _hasher.verify(stored_hash, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def needs_rehash(stored_hash: str) -> bool:
    return _hasher.check_needs_rehash(stored_hash)


# a fixed dummy hash so unknown usernames take as long as known ones (no username enumeration by timing)
_DUMMY_HASH = _hasher.hash(secrets.token_urlsafe(16))


def burn_time() -> None:
    verify_password(_DUMMY_HASH, "x")


def new_token() -> str:
    return secrets.token_urlsafe(32)


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def session_expiry(now: datetime, absolute_hours: int) -> datetime:
    return now + timedelta(hours=absolute_hours)


# ------------------------------------------------------------------------------------------ TOTP
class SecretBox:
    """Encrypts TOTP secrets at rest with a key file created at install time (readable only by the service account)."""

    def __init__(self, keys_dir: Path) -> None:
        keys_dir.mkdir(parents=True, exist_ok=True)
        path = keys_dir / "secrets.key"
        if not path.exists():
            path.write_bytes(Fernet.generate_key())
        self._f = Fernet(path.read_bytes().strip())

    def seal(self, plaintext: str) -> str:
        return self._f.encrypt(plaintext.encode()).decode()

    def open(self, sealed: str) -> str | None:
        try:
            return self._f.decrypt(sealed.encode()).decode()
        except InvalidToken:
            return None


def new_totp_secret() -> str:
    return pyotp.random_base32()


def totp_uri(secret: str, username: str, issuer: str = "Invoice Parser") -> str:
    return pyotp.TOTP(secret).provisioning_uri(name=username, issuer_name=issuer)


def qr_png_data_url(text: str, module_px: int = 6, quiet_modules: int = 4) -> str | None:
    """A QR code as a PNG data URL, made locally with OpenCV (no network, no extra dependency)."""
    import base64

    import cv2
    import numpy as np

    try:
        qr = cv2.QRCodeEncoder.create().encode(text)
    except cv2.error:
        return None
    if qr is None or qr.size == 0:
        return None
    qr = np.pad(qr, quiet_modules, constant_values=255)
    big = cv2.resize(qr, None, fx=module_px, fy=module_px, interpolation=cv2.INTER_NEAREST)
    ok, png = cv2.imencode(".png", big)
    return "data:image/png;base64," + base64.b64encode(png.tobytes()).decode() if ok else None


def totp_step(secret: str, code: str, *, after: int | None = None) -> int | None:
    """The time step (30 s) a valid code belongs to, allowing one step of clock skew either way, or None.
    Steps at or before ``after`` (the last one used) are refused, so each code signs in once (RFC 6238 s5.2)."""
    code = code.strip().replace(" ", "")
    if not (code.isdigit() and len(code) == 6):
        return None
    totp = pyotp.TOTP(secret)
    now = totp.timecode(time.time())
    for step in (now - 1, now, now + 1):
        if (after is None or step > after) and hmac.compare_digest(totp.generate_otp(step), code):
            return step
    return None


def verify_totp(secret: str, code: str) -> bool:
    return totp_step(secret, code) is not None


def new_recovery_codes(n: int = 10) -> tuple[list[str], list[str]]:
    """Return (plain codes to show once, argon2 hashes to store)."""
    plain = [f"{secrets.token_hex(3)}-{secrets.token_hex(3)}" for _ in range(n)]
    return plain, [_hasher.hash(c) for c in plain]


def use_recovery_code(hashes: list[str], code: str) -> list[str] | None:
    """If ``code`` matches, return the remaining hashes (the code is consumed); otherwise None."""
    code = code.strip().lower()
    for i, h in enumerate(hashes):
        if verify_password(h, code):
            return hashes[:i] + hashes[i + 1 :]
    return None
