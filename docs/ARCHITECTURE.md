# Architecture

Invoice Parser has two systems that share no customer data.

* **System A, the firm-local server.** It runs on the CA firm's own Windows server. It reads invoices, keeps all
  data, and exports TallyPrime import files. Staff use it through the desktop app over RDP.
* **System B, the Off Manual control plane.** A cloud web app for licensing, billing and releases. It never
  receives invoices or anything extracted from them.

```
 Firm's Windows server (System A)                                     Off Manual cloud (System B)
 ┌──────────────────────────────────────────────────────────────┐      ┌──────────────────────────────┐
 │ RDP sessions: Desktop app (Electron)                         │      │ apps/superadmin (Next.js)    │
 │   renderer (React, no network) ──IPC──▶ main process         │      │  - admin portal              │
 │                                         │ HTTP 127.0.0.1:8765│      │  - /api/v1/licenses/*        │
 │ ┌───────────────────────────────────────▼──────────────────┐ │      │  - /api/v1/releases/manifest │
 │ │ InvoiceParserApi service (FastAPI)  outbound: BLOCKED     │ │      │  - Razorpay (test mode)      │
 │ │  auth/RBAC · review · exports · audit · backups · gate    │ │      │ PostgreSQL (Prisma)          │
 │ └───────┬───────────────────────────────┬──────────────────┘ │      └──────────────▲───────────────┘
 │         │ database (SQLite / PostgreSQL)│ <data>/license      │                     │ HTTPS: licence key,
 │ ┌───────▼──────────────────────────┐ ┌──▼──────────────────┐ │                     │ installation id,
 │ │ InvoiceParserWorker service      │ │ InvoiceParserLicense│─┼─────────────────────┘ version, peak seats
 │ │ OCR · extraction · validation    │ │ (license agent)     │ │
 │ │ outbound: BLOCKED                │ │ outbound: 443 only  │ │
 │ └──────────────────────────────────┘ └─────────────────────┘ │
 └──────────────────────────────────────────────────────────────┘
```

## Repository

| Path | What it is |
|---|---|
| `packages/invoice-engine` | Offline document intelligence: file safety checks, PDF text layer, image preprocessing, OCR (RapidOCR/ONNX), layout, field extraction with evidence, tables, GST and arithmetic validation, e-invoice QR, classification, confidence scoring, duplicate detection |
| `packages/template-engine` (`tally_templates`) | Template registry (from the audit of the supplied Tally templates), reading TallyPrime's masters and transactions (JSON), voucher building, workbook writers (vouchers, new masters) and verifiers |
| `services/local-api` | FastAPI service: auth, RBAC, companies, batches, queue, review, exports, audit log, backups, migrations, licence gate |
| `services/ocr-worker` | Standalone worker process (same code as the in-API worker threads) for network isolation |
| `services/licensing` (`license_agent`) | Offline licence verification and the only outbound connection |
| `apps/desktop` | Electron + React desktop client |
| `apps/superadmin` | Off Manual control plane (Next.js, Prisma, PostgreSQL) |
| `packages/billing-engine` | Integer-paise billing, proration and GST maths (TypeScript) |
| `installer/windows` | PyInstaller bundle, WinSW services, NSIS installer, install/upgrade/rollback scripts |
| `tests/` | Unit, integration, security (network audit) tests and the synthetic invoice corpus |

## Document pipeline (System A)

1. **Upload.** Files (from the desktop, or photos from a phone capture session) are streamed into a
   content-addressed store (`documents/<company>/<sha[:2]>/<sha>.<ext>`).
   The type is sniffed from the content; the file name is display-only. Size limits apply.
2. **Queue.** One `Job` row per file. Workers claim jobs atomically (conditional UPDATE) and send heartbeats. If a
   worker dies, its job returns to the queue. Batches can be paused, resumed or cancelled.
3. **Inspection.** The file safety checks cover: PDF encryption (open password supported), page and pixel limits,
   decompression bombs, corrupt files, and active PDF content markers.
4. **Text.** Digital PDF pages use the embedded text layer. Scanned pages are deskewed, cleaned and OCR'd. Mixed
   pages OCR only their large image regions that have no text.
5. **Segmentation** (`segment.py`) splits a file into invoices. Each page is first read on its own; a titled page
   with another invoice number or supplier GSTIN starts a new invoice. A page repeating the figures of an earlier
   page of the same invoice (Original / Duplicate / Triplicate) is kept as a copy and not read again. A reviewer can correct the
   division (`page_split.py`, *Split / join…*): those pages are marked `pages_fixed` and are always read as one invoice.
6. **Extraction.** Label/value rules, party blocks, a table parser and totals. Every value carries evidence:
   method, page, bbox, confidence and raw text.
7. **E-invoice QR.** Decoded locally on every page, and compared with the invoice that page belongs to. The
   signature is checked if the IRP public key is installed; QR values are compared with printed values.
8. **Validation.** Mandatory fields, GSTIN checksums, dates, and arithmetic per line, per head and per total
   with tolerances. Values derived during validation are marked `derived`. Nothing is altered to force a
   reconciliation.
9. **Classification.** The voucher type is decided from the company's point of view, using its GSTIN (0.99),
   then PAN (0.90), then name (0.75, always reviewed). Debit notes always need a decision.
10. **Scoring and routing.** `auto_ready`, `needs_review` or `blocked`. A doubtful value on an item line sends the
    invoice to review, as a doubtful header field or total does. Duplicates are checked three ways:
    exact file, visual (perceptual hash of page 1) and accounting (supplier + invoice number + FY).
11. **Review.** Corrections are stored as `user_value` beside the extracted value and its evidence. Every edit
    re-validates and re-scores the document. Optimistic concurrency uses `version`, and an advisory lock warns
    when two people open the same invoice.
    The *In Tally* panel shows the voucher the export would write, built by the same code (`booking.py`). A bill
    found among those read from the client's Tally (`tally_bills`) is sent to review.
12. **Export.** Approved documents are turned into vouchers and written into a copy of the firm's own Tally
    Accounting Vouchers template, all in one workbook. The workbook is re-read and verified before it is released
    as a single `.xlsx`. Masters the client's Tally does not have are written into a copy of its *All Masters*
    template, checked the same way and offered beside it. Exclusions, warnings and masters required are stored with the export and shown in the app.
    Tally import itself is **not** verified automatically. Before each export the person says how the client's
    Tally takes the bills (`export_choices.py`): which kinds, stock items or amounts only (Item / Accounting
    Invoice), godown, bill by bill, TDS and voucher type. Only what applies is asked; the answers override the
    company's `ledger_mapping` for that export and are stored with it.

pdfium (page pictures and file checks) is not thread safe. Every use in a process takes `PDFIUM_LOCK`
(`pdfium_lock.py`), since page views and the worker threads run side by side.

## What is learned from a client's TallyPrime files

`tally_templates.masters` reads the masters and `tally_templates.transactions` the vouchers, both streamed, in memory.
`suggest` turns them into a `LedgerMapping` plus questions:

* a habit (a ledger, voucher type, godown, stock items or not, bill by bill or on account, TDS on the bill) is taken
  when at least 80% of the vouchers that show it agree; otherwise it becomes a question with the most used option as
  its default;
* the habits are counted from every bill read so far, not only the latest file: each bill in `tally_bills` keeps how it
  was booked (`habit`: voucher type, ledgers, rate, stock items, godowns, TDS, bill-wise; names only, no amounts).
  A file read again replaces the bills of its period (kinds and dates), and bills over a year older than the newest
  stop counting. Masters read again on their own count the stored bills
  too (`transactions.with_earlier`, `tally_files.stored_bills`);
* a change of ways is noticed when the bills of the latest five or more days, over 30 days or longer, all go one way that
  at most 20% of those before did (`transactions._change`). For one supplier's ledger or godown only those bills then
  count; from three bills on (`EARLY`) such a change is told, and not followed yet. For the whole company it is only told, never applied: the latest bills may be of another kind. TDS on one bill
  shows that it is deducted on the bill; bills without it may be under the limit (`company_memory.tds_way`);
* a suggestion can add and overwrite, not remove, so a return to the usual way is written out (`say_usual_ways`), and
  every setting a reading changes is told with its old value (`tell_changes`). Under an open question the form keeps
  the company's answer, so nothing is told there (`as_applied`, the form's `applyReading`);
* master names are followed by Tally's own ids (`guid`, kept in `tally_masters.ids`). The same id under a new name is a
  rename: the form renames its settings (`lib/tally.ts renameNames`), and on save the server renames the past bills,
  `companies.decided` and the ledger chosen on bills not exported yet (`company_memory.rename_kept`). Names Tally no
  longer has are not counted (`transactions.in_tally_now`) and are kept in `tally_masters.gone`: a bill that would use
  one gets the warning `gone_from_tally`, looked at again when files, settings or hand-added names change. A master
  whose old name a new one took over (a year end) is not followed, and suggestions name the new one
  (`transactions.replaced`, `keep_replaced`);
* the rules kept on both sides (`rename_mapping`/`renameNames`, `combined`/`mergeMapping`,
  `as_applied`/`applyReading`) are tested against one file,
  `tests/fixtures/settings_rules.json`;
* what a person chose on purpose (a setting changed by hand in the company form, an export's answers kept as the
  company's usual way, a supplier's ledger or a party chosen in review) is noted in `companies.decided`; so is an answer
  that differs from what the files proposed, even when it is what every company starts with. Reading files
  again does not change those settings; the reading says where the files differ (`company_memory.keep_decisions`), and
  the export still asks every time;
* `GET /companies/{id}/memory` shows each setting beside the bills that support it, and
  `POST /companies/{id}/memory/follow` ends a choice and takes Tally's way;
* in review, `booking.history` sums up the party's bills within a year of the invoice's date. A total over five times
  the largest of at least five bills raises the warning `unusual_total`; the value read is never changed;
* the ledger of a purchase line is chosen in this order: the reviewer's choice for this bill, the supplier's rule, the
  SAC, the purchase ledger;
* a bill is the same as one in Tally by party and number, or, where Tally has no number, by party, date and total. It is
  only ever flagged, never dropped;
* a name like the one printed is offered to the reviewer, never used on its own, and never when its GSTIN belongs to
  another PAN.

## Key properties

* **Local only:** the API binds to 127.0.0.1 and only loopback Host headers are accepted. The firewall blocks
  all outbound traffic for the API and worker services. A network audit test runs the whole cycle with sockets
  trapped.
* **Phone capture (opt-in):** when an administrator enables it, the API service also listens on one private
  office-network address for phones photographing paper invoices. That listener serves only the capture page
  and per-session encrypted requests, never `/api`; each session has its own QR code and key and expires within
  30 minutes. See `docs/PHONE_CAPTURE.md` and ADR 0009.
* **No variable cost:** no cloud OCR or AI. The models ship with the installer and are verified by SHA-256.
* **Integrity:**
  * The audit log is hash-chained and its integrity can be verified.
  * Exports are verified before release and hash-checked on download.
  * Backups carry per-file checksums.
* **Licensing never holds data hostage:** on expiry the app is read-only. Viewing, exports, downloads and
  backups keep working.

See the ADRs in `docs/adr/` for the main decisions and their trade-offs.
