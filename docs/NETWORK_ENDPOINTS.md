# Network endpoints

Every network connection the product makes. If something is not listed here, the product does not do it. The
in-app Privacy & Security centre (`GET /api/privacy`) shows the same facts.

## Firm-local server (System A)

| Process | Listens on | Outbound |
|---|---|---|
| `InvoiceParserApi` (local API) | `127.0.0.1:8765` (loopback only; requests with other Host headers are rejected) | **None.** Blocked by a Windows Firewall rule for the service. |
| `InvoiceParserApi`, phone capture (**off by default**) | Only when `IP_CAPTURE_HOST` is set: that one private office address, TCP `IP_CAPTURE_PORT` (8766). Inbound firewall rule limited to the local subnet and the private/domain profiles. Serves only `/c/...` (the capture page and encrypted per-session requests); see `docs/PHONE_CAPTURE.md`. | **None.** Phones connect in; the service never connects out. |
| `InvoiceParserWorker` (OCR / extraction) | nothing | **None.** Blocked by a Windows Firewall rule for the service. |
| `InvoiceParserLicense` (license agent) | nothing | **HTTPS (TCP 443) to the configured licence server only.** See below. |
| Desktop app (Electron, in RDP sessions) | nothing | `http://127.0.0.1:8765` only. The renderer has `connect-src 'none'`. No auto-updater, crash reporter or analytics. |
| PostgreSQL (if used) | as configured by the firm (keep it on loopback) | none required |

### License agent requests

All requests go to the base URL set at install time (`IP_LICENSE_SERVER_URL`), with TLS certificate validation
on and redirects not followed. The full contract is in `docs/LICENSING_PROTOCOL.md`.

| Request | When | Body (complete) |
|---|---|---|
| `POST /api/v1/licenses/activate` | A Firm Admin enters a licence key | `license_key`, `installation_id`, `app_version` |
| `POST /api/v1/licenses/refresh` | Once a day | `license_id`, `installation_id`, `app_version`, `seats_in_use` |
| `GET /api/v1/releases/manifest?channel=&current=` | Once a day | none (query: channel, current version) |
| `GET <artifact url>` | When a newer signed release exists | none |

`installation_id` is random (`inst_` + 32 hex characters). It carries no information about the firm, server or
network. `seats_in_use` is the peak number of signed-in users since the previous refresh.

The following are never sent: documents, images, OCR text, extracted fields, company or client names, GSTINs,
PANs, amounts, ledgers, user names, file names or paths, logs, crash dumps, hostnames or IP addresses of users.

Without a configured licence server (offline sites), the agent makes no requests at all. Licences are then
imported as files (`POST /api/license/import`).

## Off Manual control plane (System B)

| Endpoint | Caller |
|---|---|
| `/api/v1/licenses/activate`, `/api/v1/licenses/refresh`, `/api/v1/releases/manifest` | License agents (strict request schemas: unknown fields are rejected) |
| Admin portal pages | Off Manual staff only |
| `/api/webhooks/razorpay` | Razorpay (signature-verified, idempotent) |
| `https://api.razorpay.com/v1/orders` (outbound) | Control plane creating payment orders (test mode until authorised) |

## How this is enforced and tested

* **Firewall rules:** created by `installer/windows/scripts/install-services.ps1`, grouped as "Invoice Parser".
  The inbound phone capture rule exists only while phone capture is enabled (`enable-phone-capture.ps1`).
* **Phone capture listener:** `tests/integration/test_phone_capture.py` checks that it serves nothing outside
  `/c/...`, refuses public, loopback and wildcard addresses, and rejects other Host headers.
* **Static test:** `tests/security/test_network_audit.py` fails if processing code imports a networking library.
* **Dynamic test:** the same file runs upload → OCR/extraction → review → export → backup with name resolution
  and non-loopback connections trapped, and fails on any attempt.
* **Dependency test:** fails if a telemetry SDK, exporter or crash reporter is installed. FastAPI depends on the
  OpenTelemetry *API* package, which does nothing without an SDK.
