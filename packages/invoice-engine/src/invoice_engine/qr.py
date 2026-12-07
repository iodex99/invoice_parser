"""Local decoding of GST e-invoice signed QR codes.

The e-invoice QR contains a JWS (header.payload.signature) issued by the Invoice Registration Portal.
We decode the payload locally and use it as corroborating evidence. The signature is only verified when the
firm has installed the IRP public key file; otherwise the payload is reported as "decoded, not verified".
No government or third-party service is ever called.
"""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np


@dataclass
class EInvoiceQr:
    payload: dict[str, Any]
    signature_verified: bool | None  # None = no key configured, so not checked
    raw: str


def _b64url(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def decode_qr_strings(gray: np.ndarray) -> list[str]:
    det = cv2.QRCodeDetector()
    found: list[str] = []
    try:
        ok, decoded, _, _ = det.detectAndDecodeMulti(gray)
        if ok:
            found.extend(d for d in decoded if d)
    except cv2.error:
        pass
    if not found:
        try:
            text, _, _ = det.detectAndDecode(gray)
            if text:
                found.append(text)
        except cv2.error:
            pass
    return found


def parse_einvoice_jws(token: str, public_key_pem: Path | None = None) -> EInvoiceQr | None:
    parts = token.strip().split(".")
    if len(parts) != 3:
        return None
    try:
        body = json.loads(_b64url(parts[1]))
    except (ValueError, json.JSONDecodeError):
        return None
    if not isinstance(body, dict):  # any QR with three dot-separated parts reaches here, e.g. other JWTs
        return None
    data = body.get("data")
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except json.JSONDecodeError:
            return None
    if not isinstance(data, dict) or not ({"SellerGstin", "DocNo"} <= data.keys()):
        return None
    verified: bool | None = None
    if public_key_pem is not None and public_key_pem.exists():
        verified = _verify_rs256(parts, public_key_pem)
    return EInvoiceQr(payload=data, signature_verified=verified, raw=token)


def _verify_rs256(parts: list[str], pem: Path) -> bool | None:
    """True/False for a good/bad signature; None when the installed key file cannot be used (not checked)."""
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding, rsa
    from cryptography.x509 import load_pem_x509_certificate

    key: Any
    try:
        raw = pem.read_bytes()
        try:
            key = load_pem_x509_certificate(raw).public_key()
        except ValueError:
            key = serialization.load_pem_public_key(raw)
    except (OSError, ValueError, TypeError):
        return None  # a broken key file says nothing about the invoice's signature
    if not isinstance(key, rsa.RSAPublicKey):
        return None
    try:
        key.verify(_b64url(parts[2]), f"{parts[0]}.{parts[1]}".encode(), padding.PKCS1v15(), hashes.SHA256())
        return True
    except (InvalidSignature, ValueError):  # ValueError: signature part is not base64
        return False


def find_einvoice(gray: np.ndarray, public_key_pem: Path | None = None) -> EInvoiceQr | None:
    for s in decode_qr_strings(gray):
        parsed = parse_einvoice_jws(s, public_key_pem)
        if parsed:
            return parsed
    return None
