# Invoice Parser by Off Manual

Privacy-first, on-premise invoice intelligence for Indian accounting firms. Invoices are read, classified and validated entirely on the firm's own Windows server, then exported into the firm's TallyPrime import templates. No cloud OCR or AI service is used to process invoices.

Status: under active development. Firm staff: see `docs/USER_GUIDE.md`. See `docs/` for architecture, the Tally template audit and security documentation, and `CHANGELOG.md` for progress.

| Path | Contents |
|---|---|
| `import templates/` | The firm's TallyPrime sample Excel templates (source of truth for exports; never modified) |
| `packages/invoice-engine` | Offline document intelligence (PDF text, OCR, layout, extraction, GST validation) |
| `packages/template-engine` | Template registry and adapters that populate the supplied templates |
| `services/local-api` | Firm-local backend (FastAPI, database, auth, jobs, exports) |
| `services/ocr-worker` | Network-isolated processing worker pool |
| `services/licensing` | License/update agent — the only firm-local component allowed to reach Off Manual |
| `apps/desktop` | Electron desktop client |
| `apps/superadmin` | Off Manual control plane (licensing, billing, releases) |
| `packages/billing-engine` | Proration and billing calculations (integer paise) |
| `packages/shared-types` | TypeScript types for the local API, shared by the desktop client |
| `installer/windows` | PyInstaller bundle, Windows services, NSIS installer, upgrade/rollback scripts |
| `docs/` | Architecture, template audit, privacy, threat model, deployment |

## Getting started (development)

```bash
uv sync --all-packages && uv run python scripts/fetch_models.py
uv run pytest -m "not slow"
pnpm install && pnpm -r run typecheck && pnpm -r run test
IP_DATA_DIR=./var IP_LICENSE_AGENT_INPROCESS=1 uv run python -m local_api.app   # API on 127.0.0.1:8765
pnpm --filter ./apps/desktop dev                                                 # desktop client
```

Contributors and coding agents: read `CLAUDE.md` and `docs/ARCHITECTURE.md` first. Release steps and the items only
Off Manual can provide (signing keys, code-signing certificate, EULA, licence server) are in
`docs/RELEASE_CHECKLIST.md`.
