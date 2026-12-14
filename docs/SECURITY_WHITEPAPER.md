# Invoice Parser: security and privacy whitepaper

*For CA firm partners and IT administrators evaluating Invoice Parser by Off Manual.*

## Summary

Invoice Parser reads purchase and sales invoices and prepares TallyPrime import files. All of that happens on
your firm's own server. Your clients' invoices, and everything read from them, never leave your premises. The
software has no feature that could send them out, and the services that handle documents are blocked from the
Internet by Windows Firewall rules that the installer creates.

## What runs where

* **On your server:**
  * the Invoice Parser services (document reading, review, export);
  * the database (PostgreSQL or SQLite);
  * all your documents, exports and backups;
  * the desktop app your staff use over Remote Desktop.
* **At Off Manual:** your subscription, licence and payments. Nothing from your invoices.

## Document reading without the cloud

Text is taken from the PDF itself where it exists. Scans and photos are read by an OCR engine that runs on your
server's processor, using models shipped with the installer. The engine is RapidOCR with PaddleOCR models, both
open source under Apache-2.0. There is no cloud AI, no per-page fee and no usage limit.

Every value the software extracts records where it came from: the page, the position, the method and the
confidence. Reviewers see the highlighted source next to each field. Values the software computed are marked as
computed, and nothing is changed to make totals agree. When the software is unsure, it asks for review instead
of guessing.

## Access control

* Each person has their own account, with two roles: User (the daily work, including approval and Tally export)
  and Firm Admin (also users, licence, settings, backups, the audit log and deletion). Accounts made as Reviewer
  in earlier versions have the User permissions. Every action is checked on the server; staff receive only the
  licence state and dates, not its identifiers.
* A User sees only the client companies they are listed for (a Firm Admin ticks them; whoever adds a company is
  listed for it). The server checks this on every request for a company's batches, documents and their files and
  page images, exports, learned corrections, phone capture and dashboard figures. A company someone may not see
  answers as if it did not exist, and search does not reach it. Changes are recorded in the audit log, and taking
  someone off a company releases their review locks there and closes their phone capture codes for it.
* Passwords are stored with Argon2id. Accounts lock after repeated failures. Two-step sign-in (authenticator
  app, plus single-use recovery codes) is available for every user, and a Firm Admin can require it per person:
  until it is set up that person can do nothing else, and they cannot turn it off. With it on, the phone-capture
  QR code is shown only after a fresh authenticator code.
* Sessions expire after 30 minutes idle and after 12 hours in total.
* A complete audit trail records sign-ins, edits, approvals, exports, downloads and administrative changes. It
  is tamper-evident (hash-chained) and can be verified from the app.

## Data protection on the server

* Data lives in `%ProgramData%\InvoiceParser`, readable only by Administrators and the Invoice Parser services.
* Each service runs under its own low-privilege Windows account.
* Authenticator secrets and PDF passwords are encrypted at rest.
* Daily automatic backups carry integrity checksums. Restores are verified before anything is changed.

## What Invoice Parser sends to Off Manual

Once a day, the licence service sends:

* your licence key or licence id;
* a random installation id;
* the app version;
* the highest number of users signed in at the same time.

It also asks whether a signed update is available. That is all. See `NETWORK_ENDPOINTS.md` for the exact list.

## If your subscription lapses

After a grace period the app becomes read-only. You can still sign in, see everything, download exports, export
approved documents and take backups. Your data is never locked away.

## Updates

Updates are signed by Off Manual and checked twice before installation: the signature and the file hash. Nothing
installs automatically. Your administrator starts each upgrade, and the installer takes a backup first. A
rollback script returns to the previous version if needed.

## Honest limits

* Accuracy depends on scan quality. Scanned documents are always checked against confidence thresholds, and
  difficult ones go to review.
* The generated Tally files are checked against the structure of your Tally templates before release. Importing
  them into TallyPrime is a step your team performs, and they should spot-check the first imports.
* Backups contain the key that protects stored secrets. Keep backup copies on encrypted storage.
