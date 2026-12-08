"""The phone-facing listener for phone capture. See capture.py and docs/PHONE_CAPTURE.md.

This is a separate application on a separate address (the server's office-network IP), started only when an
administrator sets ``IP_CAPTURE_HOST``. It serves the capture page and one encrypted endpoint, nothing else: none
of the API under /api is reachable here, and it never answers with document contents.
"""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .capture import (
    CaptureError,
    add_page,
    authenticate,
    close_session,
    delete_page,
    ends_at,
    expire_if_due,
    find_by_token,
    finish_invoice,
    pending_pages,
)
from .db import CaptureSession, User, utcnow
from .deps import AppState

STATIC = Path(__file__).resolve().parent / "capture_static"
_TOKEN = re.compile(r"^[A-Za-z0-9_-]{43}$")
_ASSETS = {"capture.js": "text/javascript; charset=utf-8", "capture.css": "text/css; charset=utf-8"}
_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",  # the address holds the token: never pass it on
    "Cache-Control": "no-store",
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; "
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    ),
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "geolocation=(), microphone=(), payment=(), usb=()",
}


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"detail": {"code": code, "message": message}})


def _not_found() -> JSONResponse:
    return _error(404, "not_found", "This QR code is not valid. Make a new one on the computer.")


async def _read_capped(request: Request, limit: int) -> bytes | None:
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else ""


def _state_out(db: Any, s: CaptureSession, settings: Any) -> dict[str, Any]:
    open_ = s.status == "open"
    pages = pending_pages(db, s) if open_ else []
    end = ends_at(s) if open_ else None
    return {
        "status": s.status,
        # the phone counts down from this: its own clock may not agree with the server's
        "seconds_left": max(0, int((end - utcnow()).total_seconds())) if end else None,
        "last_seq": s.last_seq,
        "invoices_sent": s.invoices,
        "pending": [{"id": p.id, "problems": p.problems} for p in pages],
        "max_pages": settings.capture_max_pages,
        "max_invoices": settings.capture_max_invoices,
        "idle_minutes": s.idle_minutes,
    }


def create_capture_app(state: AppState) -> FastAPI:
    settings = state.settings
    assert settings.capture_host
    app = FastAPI(title="Invoice Parser phone capture", docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=[settings.capture_host])
    body_limit = settings.capture_max_photo_mb * 1024 * 1024 + 64 * 1024

    @app.middleware("http")
    async def headers(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        resp = await call_next(request)
        for k, v in _HEADERS.items():
            resp.headers.setdefault(k, v)
        return resp

    @app.get("/c/assets/{name}")
    def asset(name: str) -> Response:
        if name not in _ASSETS:
            return _not_found()
        return FileResponse(STATIC / name, media_type=_ASSETS[name])

    @app.get("/c/{token}")
    def page(token: str) -> Response:
        # The page is the same for every code: the token and key are read from the address in the browser. No
        # database lookup here, so the page itself says nothing about whether a token is valid.
        if not _TOKEN.match(token):
            return _not_found()
        return FileResponse(STATIC / "index.html", media_type="text/html; charset=utf-8")

    @app.get("/c/{token}/state")
    def session_state(token: str) -> Response:
        if not _TOKEN.match(token):
            return _not_found()
        with state.sessionmaker() as db:
            s = find_by_token(db, token)
            if s is None:
                return _not_found()
            if s.status == "open" and expire_if_due(db, settings, s):
                db.commit()
            return JSONResponse(_state_out(db, s, settings))

    @app.post("/c/{token}/op")
    async def operation(token: str, request: Request) -> Response:
        if not _TOKEN.match(token):
            return _not_found()
        try:
            seq = int(request.headers.get("x-capture-seq", ""))
        except ValueError:
            return _error(400, "bad_request", "The request could not be read.")
        if not 0 < seq < 2**31:
            return _error(400, "bad_request", "The request could not be read.")
        body = await _read_capped(request, body_limit)
        if body is None:
            return _error(413, "too_large", f"The photo is larger than {settings.capture_max_photo_mb} MB.")
        if state.license.status().read_only:
            return _error(403, "read_only", "The system is read-only until its licence is renewed.")
        with state.sessionmaker() as db:
            s = find_by_token(db, token)
            if s is None:
                return _not_found()
            try:
                header, payload = authenticate(db, state, s, seq, body, _client_ip(request))
                action = header.get("action")
                if action == "page":
                    r = add_page(db, settings, s, payload)
                    out: dict[str, Any] = {
                        "page_id": r.page.id,
                        "ok": r.check.ok,
                        "problems": [
                            {"code": p.code, "severity": p.severity.value, "message": p.message}
                            for p in r.check.problems
                        ],
                    }
                elif action == "delete":
                    delete_page(db, s, str(header.get("page_id", "")))
                    out = {"deleted": True}
                elif action == "finish":
                    ids = header.get("page_ids")
                    if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
                        raise CaptureError(400, "bad_request", "The request could not be read.")
                    doc = finish_invoice(db, state, s, ids)
                    out = {"invoice": s.invoices, "document_id": doc.id}
                elif action == "end":
                    close_session(db, settings, s, db.get(User, s.user_id), "closed_on_phone")
                    db.commit()
                    out = {"ended": True}
                else:
                    raise CaptureError(400, "bad_request", "The request could not be read.")
            except CaptureError as e:
                db.rollback()
                return _error(e.status, e.code, e.message)
            db.refresh(s)
            out["state"] = _state_out(db, s, settings)
            return JSONResponse(out)

    return app
