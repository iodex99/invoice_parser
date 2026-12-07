# Licensing and update protocol

This is the contract between the firm-local **license agent** (`services/licensing`) and the Off Manual
**control plane** (`apps/superadmin`). The license agent is the only firm-local component that makes outbound
network requests. Everything it sends is listed here; the control plane rejects any request field not listed.

## Principles

* A licence is a signed statement of what the firm paid for. It is verified **offline** with an Ed25519 public key
  built into the app. No network call is needed to start or use the app while the licence is valid.
* Nothing about invoices, clients, companies, GSTINs, ledgers, users, file names or usage volumes is sent.
* When a licence lapses the app becomes **read-only**: the firm can still sign in, view everything, export already
  approved documents, download exports and take backups. Data is never locked away.
* There are no usage limits (documents, pages, companies). The only licensed quantity is concurrent seats.

## Signed envelope

Licences and release manifests share one envelope format:

```
<prefix>.<payload>.<signature>
```

* `prefix` is `IPL1` for a licence or `IPM1` for a release manifest.
* `payload` is the base64url (no padding) encoding of UTF-8 JSON.
* `signature` is the base64url (no padding) Ed25519 signature over the ASCII bytes `<prefix>.<payload>`.

The verifier checks the signature over the bytes it received before parsing the JSON. Canonical JSON is
therefore not required, but issuers should emit sorted keys without whitespace.

The payload names its signing key in `key_id`. The app ships a keyring (`key_id` → raw 32-byte public key,
base64). Keys are rotated by shipping the new public key in a release before the control plane starts signing with
it. Private keys live only in the control plane's secret store (environment / KMS), never in the repository or in
the desktop app.

## Licence payload (`IPL1`)

| Field | Type | Meaning |
|---|---|---|
| `format` | int | `1` |
| `key_id` | string | Signing key id |
| `license_id` | string | Stable id of the licence |
| `firm_id` | string | Customer account id at Off Manual |
| `firm_name` | string | Customer firm's display name (shown in the app's About box) |
| `plan` | string | Plan code, informational |
| `seats` | int ≥ 1 | Concurrent signed-in users allowed |
| `installation_id` | string \| null | The installation this licence is bound to (null only for an unbound offline licence) |
| `issued_at` | RFC 3339 UTC | When this token was signed |
| `valid_from` | RFC 3339 UTC | Start of the paid period |
| `valid_until` | RFC 3339 UTC | End of the paid period |
| `grace_days` | int ≥ 0 | Days after `valid_until` with full function (payment delays, offline renewals) |
| `status` | `"active"` \| `"suspended"` | `suspended` makes the app read-only immediately |

### States computed by the agent

| State | Condition | App behaviour |
|---|---|---|
| `unlicensed` | No licence installed | Setup and read-only use only |
| `invalid` | Bad signature, unknown key, wrong installation, malformed | Read-only |
| `clock_error` | Clock rolled back (see below) | Read-only until the clock is corrected |
| `not_yet_valid` | now < `valid_from` − 1 day | Read-only |
| `active` | `valid_from` ≤ now ≤ `valid_until` and `status` = active | Full function |
| `grace` | `valid_until` < now ≤ `valid_until` + `grace_days` | Full function with a renewal banner |
| `expired` | Past the grace window | Read-only |
| `suspended` | `status` = suspended | Read-only |

### Clock-rollback detection

The agent stores the latest trustworthy time it has seen. That is the maximum of the wall clock at each check,
each licence's `issued_at` and the server time of each successful refresh. The value is kept in a local state
file protected by an HMAC under the installation's local key.

If the wall clock is more than 24 hours behind that value, the state is `clock_error`. If the state file is
missing or its HMAC fails, the agent rebuilds it from the licence's `issued_at`. Deleting the file therefore
gains nothing.

## Endpoints (control plane, HTTPS only)

Base URL: configured at install (`IP_LICENSE_SERVER_URL`). TLS certificate validation is always on.

### `POST /api/v1/licenses/activate`

Request (exactly these fields):

```json
{"license_key": "XXXX-XXXX-XXXX-XXXX", "installation_id": "inst_…", "app_version": "0.1.0"}
```

Response `200`: `{"token": "IPL1.…", "server_time": "…"}`.
Errors: `400` malformed or unknown field, `404` unknown key, `409` key already bound to another installation
(transfer from the portal), `429` rate limited.

### `POST /api/v1/licenses/refresh`

Request:

```json
{"license_id": "…", "installation_id": "inst_…", "app_version": "0.1.0", "seats_in_use": 3}
```

`seats_in_use` is the peak number of concurrent sessions since the last refresh. It is the only usage figure
ever sent, and it is used to suggest seat upgrades. Response `200`: `{"token": "IPL1.…", "server_time": "…"}`
(possibly a renewed or suspended licence).

The agent refreshes once a day when online. Failures are silent apart from a status line in the Privacy &
Security centre.

### `GET /api/v1/releases/manifest?channel=stable&current=0.1.0`

Response `200`: `{"manifest": "IPM1.…"}` where the payload is:

| Field | Type |
|---|---|
| `format` | `1` |
| `key_id` | string |
| `channel` | `stable` \| `beta` |
| `version` | semver |
| `released_at` | RFC 3339 |
| `min_supported_version` | semver: older installs must update before the next licence refresh is honoured |
| `artifacts` | list of `{name, url, sha256, size}`; `url` must be HTTPS on the release host |
| `notes` | short plain-text release notes |
| `rollback_to` | semver \| null: if set, the channel was rolled back and this older version is the recommended one |

The agent verifies the manifest signature, downloads the installer to the server's update folder and checks its
SHA-256 and size. Before it is run, it also checks the file's Authenticode signature, which needs a code-signing
certificate; see the release checklist.

The agent never installs anything by itself. A Firm Admin starts the upgrade from the app. The installer keeps
the previous version's installer and a pre-upgrade backup, which together allow a rollback.

## What is never sent

Documents, page images, OCR text, extracted fields, company or client names, GSTINs, PANs, ledgers, amounts,
user names, e-mail addresses of firm staff, file names or paths, database contents, logs, crash dumps, IP
addresses of firm users, hostnames, or analytics of any kind.
