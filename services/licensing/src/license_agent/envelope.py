"""Signed envelopes: ``<prefix>.<base64url payload>.<base64url Ed25519 signature over "<prefix>.<payload>">``."""

from __future__ import annotations

import base64
import binascii
import json
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

LICENSE_PREFIX = "IPL1"
MANIFEST_PREFIX = "IPM1"
MAX_TOKEN_LENGTH = 64 * 1024


class EnvelopeError(ValueError):
    pass


def b64url_decode(s: str) -> bytes:
    if not s or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for c in s):
        raise EnvelopeError("not base64url")
    try:
        return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    except (binascii.Error, ValueError) as e:
        raise EnvelopeError("not base64url") from e


def b64url_encode(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def public_key_from_b64(raw_b64: str) -> Ed25519PublicKey:
    raw = base64.b64decode(raw_b64)
    if len(raw) != 32:
        raise EnvelopeError("an Ed25519 public key is 32 bytes")
    return Ed25519PublicKey.from_public_bytes(raw)


def verify(token: str, prefix: str, keyring: dict[str, Ed25519PublicKey]) -> dict[str, Any]:
    """Verify the signature over the received bytes, then parse the payload. Raises EnvelopeError."""
    token = token.strip()
    if len(token) > MAX_TOKEN_LENGTH:
        raise EnvelopeError("token too long")
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != prefix:
        raise EnvelopeError(f"not an {prefix} token")
    payload_bytes = b64url_decode(parts[1])
    sig = b64url_decode(parts[2])
    try:
        payload = json.loads(payload_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise EnvelopeError("payload is not JSON") from e
    if not isinstance(payload, dict):
        raise EnvelopeError("payload is not an object")
    key = keyring.get(str(payload.get("key_id")))
    if key is None:
        raise EnvelopeError("signed with an unknown key")
    try:
        key.verify(sig, f"{parts[0]}.{parts[1]}".encode("ascii"))
    except InvalidSignature as e:
        raise EnvelopeError("bad signature") from e
    return payload


def sign(payload: dict[str, Any], prefix: str, private_key: Ed25519PrivateKey) -> str:
    """Issuer side (used by tests; the control plane signs in production)."""
    body = b64url_encode(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8"))
    sig = private_key.sign(f"{prefix}.{body}".encode("ascii"))
    return f"{prefix}.{body}.{b64url_encode(sig)}"
