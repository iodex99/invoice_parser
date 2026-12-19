"""FastAPI application factory and the service entry point."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.exception_handlers import http_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy import func, select
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import __version__
from .backup import BackupScheduler
from .config import Settings, get_settings
from .db import User, make_engine, make_sessionmaker
from .deps import AppState, DbDep
from .licensing import LicenseGate
from .retention import RetentionScheduler
from .routes_admin import router as admin_router
from .routes_auth import router as auth_router
from .routes_booking import router as booking_router
from .routes_capture import router as capture_router
from .routes_docs import router as docs_router
from .routes_license import router as license_router
from .security import SecretBox
from .worker import WorkerPool

log = logging.getLogger(__name__)

_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
}
# codes for errors raised by the framework itself (unknown route, wrong method, unreadable multipart body ...)
_HTTP_CODES = {400: "bad_request", 404: "not_found", 405: "method_not_allowed", 413: "too_large"}


def create_app(settings: Settings | None = None, *, ocr_engine: Any = None, migrate_schema: bool = True) -> FastAPI:
    settings = settings or get_settings()
    settings.ensure_dirs()
    engine = make_engine(settings.db_url)
    if migrate_schema:
        # Versioned schema migrations (Alembic) for SQLite and PostgreSQL alike; also run by the installer.
        from .migrate import upgrade

        upgrade(engine)
    maker = make_sessionmaker(engine)
    state = AppState(settings, maker, SecretBox(settings.keys_dir), LicenseGate(settings))
    pool = WorkerPool(settings, maker, state.box, ocr_engine) if settings.run_worker else None
    backups = (
        BackupScheduler(settings, settings.auto_backup_hours, settings.auto_backup_keep)
        if settings.run_worker and settings.auto_backup_hours > 0
        else None
    )
    retention = RetentionScheduler(settings, maker) if settings.run_worker and settings.retention_days > 0 else None

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        from .capture import sweep

        with maker() as db:  # phone photos left by sessions that ended while the service was stopped
            sweep(db, settings)
            db.commit()
        if pool:
            pool.start()
        if backups:
            backups.start()
        if retention:
            retention.start()
        yield
        if retention:
            retention.stop()
        if backups:
            backups.stop()
        if pool:
            pool.stop()
        engine.dispose()

    app = FastAPI(
        title="Invoice Parser local API",
        version=__version__,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )  # no public schema browser on the server
    app.state.ip = state
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=settings.allowed_hosts)

    @app.middleware("http")
    async def read_only_when_unlicensed(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        if state.license.blocks(request.method, request.url.path):
            st = state.license.status()
            return JSONResponse(
                status_code=403,
                content={"detail": {"code": "read_only", "message": st.message, "license_state": st.state.value}},
            )
        return await call_next(request)

    @app.middleware("http")
    async def security_headers(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        resp = await call_next(request)
        for k, v in _SECURITY_HEADERS.items():
            resp.headers.setdefault(k, v)
        return resp

    @app.exception_handler(RequestValidationError)
    async def validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        # Do not echo submitted values back (they may contain passwords); report locations and messages only.
        errors = [{"loc": list(e.get("loc", [])), "msg": e.get("msg", "")} for e in exc.errors()]
        return JSONResponse(
            status_code=422,
            content={"detail": {"code": "invalid_request", "message": "Invalid request.", "errors": errors}},
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, exc: StarletteHTTPException) -> Response:
        # Our own errors already carry {"code", "message"}; give the framework's plain-text ones the same shape.
        if not isinstance(exc.detail, dict):
            exc = HTTPException(
                exc.status_code,
                detail={"code": _HTTP_CODES.get(exc.status_code, "http_error"), "message": str(exc.detail)},
                headers=exc.headers,
            )
        return await http_exception_handler(request, exc)

    @app.get("/api/health")
    def health(db: DbDep) -> dict[str, Any]:
        users = db.execute(select(func.count(User.id))).scalar() or 0
        lic = state.license.status()
        return {
            "status": "ok",
            "version": state.settings.app_version,
            "setup_required": users == 0,
            "license": {"state": lic.state.value, "read_only": lic.read_only},
        }

    app.include_router(auth_router)
    app.include_router(admin_router)
    app.include_router(docs_router)
    app.include_router(booking_router)
    app.include_router(license_router)
    app.include_router(capture_router)
    return app


def run() -> None:
    """Service entry point. The API binds to the loopback interface only. When phone capture is configured, a
    second listener on the office-network address serves the phone capture page and nothing else."""
    import asyncio

    import uvicorn

    from .capture_app import create_capture_app
    from .config import capture_host_problem

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    settings = get_settings()
    if settings.host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("Refusing to listen on a non-loopback address.")
    if settings.capture_host and (problem := capture_host_problem(settings.capture_host)):
        raise SystemExit(f"IP_CAPTURE_HOST: {problem}")
    common: dict[str, Any] = {"log_level": "info", "access_log": False, "server_header": False, "proxy_headers": False}
    app = create_app(settings)
    servers = [uvicorn.Server(uvicorn.Config(app, host=settings.host, port=settings.port, **common))]
    if settings.capture_host:
        tls: dict[str, Any] = {}
        if settings.capture_tls_cert and settings.capture_tls_key:
            tls = {"ssl_certfile": str(settings.capture_tls_cert), "ssl_keyfile": str(settings.capture_tls_key)}
        capture = create_capture_app(app.state.ip)
        servers.append(
            uvicorn.Server(
                uvicorn.Config(
                    capture, host=settings.capture_host, port=settings.capture_port, lifespan="off", **common, **tls
                )
            )
        )
        log.info("phone capture listening on %s", settings.capture_url_base)

    async def serve_all() -> None:
        await asyncio.gather(*(s.serve() for s in servers))

    asyncio.run(serve_all())


if __name__ == "__main__":
    run()
