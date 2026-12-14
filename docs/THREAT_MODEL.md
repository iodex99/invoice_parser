# Threat model

Method: STRIDE over the components in `docs/ARCHITECTURE.md`. Status is **Mitigated** (control implemented and
tested), **Partial**, or **Open** (accepted or planned). Owner of open items: Off Manual engineering.

## Assets

1. Client invoices and extracted financial data (confidential, regulated).
2. Firm user credentials and sessions.
3. Integrity of exported accounting data (wrong vouchers in Tally are costly).
4. Licence integrity (revenue) and update integrity (code execution on firm servers).
5. Off Manual payment and licensing records.

## Trust boundaries

* RDP user session ↔ desktop main process ↔ local API (loopback HTTP)
* Local API ↔ worker ↔ database / document store (same server, separate service accounts)
* Phone on the office network ↔ phone capture listener (only when enabled)
* License agent ↔ Internet ↔ control plane
* Control plane ↔ Razorpay

## Threats and controls

| # | Threat | Control | Status |
|---|---|---|---|
| S1 | Another local user or process calls the API pretending to be staff | Bearer sessions (opaque 256-bit tokens, stored hashed), idle and absolute expiry, Argon2id passwords, lockout, TOTP (optional, or required per person by a Firm Admin); the token never reaches the renderer | Mitigated |
| S2 | A web page in a browser on the server reaches the API (DNS rebinding) | Host-header allowlist (127.0.0.1/localhost), no cookies (no ambient credentials), no CORS | Mitigated |
| S3 | Forged licence | Ed25519 signature over received bytes; keyring shipped in the app; test keys refused unless explicitly enabled | Mitigated |
| S4 | Malicious update | Signed manifest, HTTPS, size and SHA-256 checks, Authenticode status check; installs are started only by an admin | Partial: Authenticode needs Off Manual's code-signing certificate |
| T1 | Tampering with the audit trail | Hash-chained rows; `GET /api/audit/verify` detects edits and deletions (tested) | Mitigated (a DB administrator can rewrite the whole chain; mitigated only by backups kept elsewhere) |
| T2 | Concurrent reviewers overwrite each other | Optimistic concurrency (`version`, 409), advisory locks (423) named to colleagues; *Next* takes the next unlocked invoice in one conditional update; an idle reviewer's lock is let go | Mitigated |
| T3 | Formula injection in exported Excel (`=HYPERLINK(...)` in a supplier name) | Text cells forced to string type; free-text formula triggers prefixed; the verifier rejects any formula | Mitigated |
| T4 | Tampered export file between creation and download | SHA-256 recorded at creation and checked at download | Mitigated |
| T5 | Corrupt or malicious backup restored | Manifest checksums verified before anything is touched; zip-slip checks; current data moved aside, not deleted | Mitigated |
| T6 | Clock rolled back to extend a licence | HMAC-protected high-water mark; `clock_error` makes the app read-only | Mitigated (an attacker who also deletes the clock file falls back to the licence's issue time) |
| R1 | A user denies approving or exporting | Audit records user, time and action for every decision, export and download | Mitigated |
| I1 | Document data leaks to the Internet | Outbound firewall block for the API and worker; no network libraries in processing code; trapped-socket test; license agent has no document access | Mitigated |
| I2 | Secrets appear in logs or audit | Audit strips secret-named keys; validation errors do not echo input; access log disabled | Mitigated |
| I3 | Other Windows users read the data folder | ACLs: Administrators, SYSTEM and the service accounts only | Mitigated by the installer; firms must not loosen them |
| I4 | Backups copied off the server are read | Backups contain the local key file; they must be stored on encrypted media | Open: in-app backup encryption is planned; documented in the deployment checklist |
| I5 | Untrusted document text influences behaviour (prompt-injection-like) | No LLM; text is treated as data; extracted values never execute; classification is rule-based with evidence | Mitigated |
| D1 | Decompression bomb, giant PDF, endless pages | Size, page and pixel limits; bomb detection; per-job failure isolation and retries | Mitigated |
| D2 | A poison document crashes the worker repeatedly | Extraction exceptions become an `extract_internal_error` issue; jobs fail after N attempts; heartbeats recover dead workers | Mitigated |
| E1 | A standard user approves, exports or manages users | Server-side permission check on every route (RBAC), tested | Mitigated |
| E2 | A user reads or changes the documents of a client company they do not work on | Per-company access list checked on the server for every company, batch, document, file, page image, export, rule and capture route; such companies answer 404 and are left out of lists, search and counts; changes audited | Mitigated (tested) |
| E2 | Renderer compromise (XSS) leads to code execution | `contextIsolation`, `sandbox`, no `nodeIntegration`, strict CSP, navigation and new windows denied, IPC argument validation and path allowlist | Mitigated (see `apps/desktop` README) |
| E3 | Compromised license agent pivots to data | Separate virtual account with ACL access to `data\license` only | Mitigated by installer ACLs |
| E4 | API service compromise | Runs as a virtual service account (not SYSTEM) with no outbound network | Partial: same-host compromise exposes the data the service legitimately holds |
| C1 | Someone on the office network uploads photos into a firm's batch | Capture off by default; a new random 256-bit token and a separate 256-bit key per session (key only in the URL fragment); AES-256-GCM on every request; five decrypt failures lock the session; first phone's address only; 10-minute idle and 30-minute total expiry | Mitigated (tested) |
| C2 | Replay or alteration of recorded phone requests | Sequence number in the authenticated data, must strictly increase (atomic update) | Mitigated (tested) |
| C3 | Passive listener on the office Wi-Fi reads invoice photos | Photos travel only inside AES-GCM; the key never crosses the network | Mitigated |
| C4 | Active attacker on the office network (ARP spoofing, rogue access point) alters the capture page to steal the key | Optional HTTPS with the firm's certificate (`IP_CAPTURE_TLS_CERT`) | Partial: without a certificate this is not prevented; documented in `docs/PHONE_CAPTURE.md` |
| C5 | The capture listener exposes the API | Separate app with a route allowlist (`/c/...` only), Host-header check, strict CSP, private address only; the main API stays on loopback | Mitigated (tested) |
| C6 | Photo location or device data reach the server | The phone re-encodes photos before sending, dropping EXIF/GPS | Mitigated |
| P1 | Razorpay webhook forgery or replay | HMAC over the raw body (timing-safe); unique event id (idempotent) | Mitigated (control plane) |
| P2 | Accidental live charges | Live keys refused unless `ALLOW_LIVE_PAYMENTS=true`, which requires the owner's authorisation | Mitigated |

## Out of scope / assumptions

* Physical security of the server and Windows hardening (patching, RDP with NLA, strong admin passwords) are the
  firm's responsibility. See `docs/DEPLOYMENT_SECURITY_CHECKLIST.md`.
* A malicious Windows Administrator on the server can read everything. This is inherent to on-premise
  software.
