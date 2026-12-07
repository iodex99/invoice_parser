# Invoice Parser by Off Manual

Privacy-first, on-premise invoice intelligence for Indian accounting firms. Invoices are read, classified and validated entirely on the firm's own Windows server, then exported into the firm's TallyPrime import templates. No cloud OCR or AI service is used to process invoices.

Status: under active development. See `docs/` for architecture, the Tally template audit and security documentation, and `CHANGELOG.md` for progress.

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
| `docs/` | Architecture, template audit, privacy, threat model, deployment |
