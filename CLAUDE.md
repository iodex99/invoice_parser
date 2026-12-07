# Working in this repository

Invoice Parser by Off Manual: on-premise invoice reading and TallyPrime export for Indian CA firms. Read
`docs/ARCHITECTURE.md` first.

## Non-negotiable rules

1. **No document data leaves the firm's server.** Do not add network calls, cloud AI/OCR, telemetry, analytics,
   crash upload or remote access to `invoice_engine`, `tally_templates`, `local_api`, `ocr_worker` or the
   desktop renderer. Only `license_agent` may use the network, and only with the fields in
   `docs/LICENSING_PROTOCOL.md`. `tests/security/test_network_audit.py` must keep passing.
2. **Never fabricate.** Do not invent extracted values, test results, benchmark numbers or "verified" claims.
   Tally import is not verified automatically; never say it is.
3. **Evidence first.** Every extracted value keeps its evidence. Corrections go to `user_value`. Do not alter
   extracted values to make totals reconcile; flag the issue for review instead.
4. **Templates are the source of truth.** `import templates/*.xlsx` are never modified. Exports fill only
   Read-Me-listed columns, with values only, and must pass `verify_accounting_workbook`.
5. **Money is Decimal (Python) or integer paise (TypeScript).** Never floats. Dates in India are DD-MM-YYYY for
   display; billing days are Asia/Kolkata.
6. **Secrets:** never commit keys, passwords, `.env` files or signing material. Test keys are generated per test.
7. **No GPL/AGPL runtime dependencies** (`scripts/check_licenses.py`).

## Commands

```bash
uv sync --all-packages                    # Python workspace (Python 3.13)
uv run python scripts/fetch_models.py     # OCR models (SHA-256 verified), needed for OCR and slow tests
uv run ruff check . && uv run ruff format --check .
uv run mypy packages services/local-api/src services/licensing/src services/ocr-worker/src
uv run pytest -m "not slow"               # fast suite (includes the network audit)
uv run pytest -m slow                     # OCR on simulated scans
python tests/synthetic-invoices/generate.py OUT --count 60 --seed 777 --raster
python tests/synthetic-invoices/evaluate.py OUT [--scans]
pnpm install && pnpm -r run typecheck && pnpm -r run test     # TypeScript apps
pnpm audit --prod --audit-level high                          # CI fails on high advisories
# control plane against PostgreSQL (disposable database; tables are emptied):
cd apps/superadmin && DATABASE_URL=... pnpm prisma:deploy && TEST_DATABASE_URL=... pnpm exec vitest run tests/db
```

Run the API locally:

```bash
IP_DATA_DIR=./var IP_LICENSE_AGENT_INPROCESS=1 uv run python -m local_api.app
```

It refuses to bind to a non-loopback address. Without a licence it is read-only; for development, import a
licence signed with a test key, or construct `Settings(enforce_license=False)` in tests.

## Conventions

* Control plane schema changes need a committed Prisma migration (`pnpm prisma:migrate --name <change>`); CI
  fails on drift between `prisma/migrations` and `schema.prisma`.
* Python: ruff (line length 120), strict mypy, pydantic v2, SQLAlchemy 2 typed models. Every schema change needs
  an Alembic revision: `python -m local_api.migrate "message"`. `test_migrations_match_models` fails otherwise.
* API errors: `{"detail": {"code", "message", ...}}`. Request models use `extra="forbid"`. Mutating document
  endpoints take `version` (optimistic concurrency).
* Every state-changing action writes an audit record, without secrets or document contents.
* Tests: synthetic invoices only (`tests/synthetic-invoices`). Never commit real client documents.
* Commits: conventional style (`feat(scope): …`, `fix(engine): …`). Never force-push or rewrite history.
