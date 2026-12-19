# Privacy architecture

**Promise:** a CA firm's invoices, its clients' data and everything derived from them stay on the firm's own
server. Off Manual cannot see them, because the product has no way of sending them anywhere. This is a property
of the architecture, not only a policy.

## How the promise is kept

| Measure | Where |
|---|---|
| All reading of documents (PDF text, OCR, extraction, validation, classification) runs on the firm's server with bundled models | `packages/invoice-engine`, `models/ocr/manifest.json` (SHA-256 pinned, fetched at build time, never at runtime) |
| No cloud AI or OCR service, no LLM, no paid API | No such client library is a dependency; the network audit test enforces it |
| The services that touch documents cannot reach the network | Windows Firewall outbound block rules for `InvoiceParserApi` and `InvoiceParserWorker` |
| The only process with network access cannot read documents | `InvoiceParserLicense` runs as its own virtual account; ACLs give it `data\license` only, with no access to the database or document store |
| Requests to Off Manual use fixed, allowlisted fields | `license_agent/agent.py` (pydantic models with `extra="forbid"`); the control plane rejects unknown fields |
| No telemetry, analytics, crash upload or remote access | No SDKs installed (tested); the Electron renderer has `connect-src 'none'`; no auto-updater |
| The desktop renderer never holds the session token | The token is kept in the Electron main process; the renderer calls an allowlisted IPC API |
| The API serves only this machine | Binds to 127.0.0.1, checks Host headers, no public API schema |
| Data at rest is under firm control | `%ProgramData%\InvoiceParser`, ACL-restricted; TOTP secrets and PDF passwords are encrypted with a local key |
| Lapsed licence does not lock data away | Read-only mode keeps viewing, exports, downloads and backups working |

## What Off Manual does hold (System B)

* The firm's account details: name, contact, GSTIN for Off Manual's own tax invoices, and state.
* Its plan, seats, subscription periods, licence keys (stored hashed) and installations: a random id, app
  version and last-seen time.
* Payments made through Razorpay: ids, amounts and status only. No card or UPI details are stored.
* Off Manual's own GST invoices to the firm.

## Data subject requests and retention (firm side)

The firm is the data controller for its clients' data. Within the app it can:

* export any approved data;
* back up and restore everything;
* delete a single document (Firm Admin, with a reason). This removes its record, extracted data and cached page
  images, and the stored file once no other document uses it. It works even when the licence has lapsed;
* delete the server's copy of an export package;
* set a retention period (`IP_RETENTION_DAYS` in `service.env`; 0, the default, keeps everything). Exported,
  rejected, duplicate and excluded documents, and export packages, are then deleted that many days after their
  last change. Documents still in review or approved but not exported are never deleted automatically;
* delete a company (Firm Admin), with everything held for it, including the names and the bill list read from its
  TallyPrime files. The files themselves are never kept;
* delete everything at uninstall (asked explicitly; the default keeps data).

Every deletion is in the audit log: who, when, which record and why. The log keeps none of the contents.

Limits: backups made before a deletion still hold the document until they are pruned (the last 14 automatic
backups are kept by default), and copies outside the app, such as files already imported into Tally or saved
elsewhere, are the firm's to handle.

## Verification a firm can do itself

1. Check the outbound firewall rules in group "Invoice Parser" (`Get-NetFirewallRule -Group "Invoice Parser"`).
2. Watch network activity of the three services (for example with Resource Monitor). Only
   `invoice-parser-license-agent.exe` connects out, to the licence server, about once a day.
3. Read `GET /api/privacy` in the app's Privacy & Security centre.
4. Disconnect the server from the internet: everything except licence renewal and update checks keeps working.
