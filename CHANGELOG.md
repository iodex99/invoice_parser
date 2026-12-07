# Changelog

All notable changes. Versions follow semantic versioning. Dates are IST.

## [Unreleased]

### Added
- **Template audit:** the supplied TallyPrime templates are inventoried and their field rules documented.
- **Invoice engine (offline):**
  - file safety inspection; PDF text layer; image preprocessing (deskew, orientation, quality);
  - local OCR (RapidOCR/ONNX, English primary + multilingual fallback);
  - layout-aware extraction with evidence; tables; GSTIN/PAN/date/amount parsing;
  - arithmetic and GST validation with tolerances; e-invoice QR decoding;
  - voucher classification from the company's perspective; confidence routing; duplicate detection.
- **Synthetic invoice corpus** (3 layouts, credit notes, multi-page, simulated scans) and evaluator.
  - Digital PDFs: 100% on 60 held-out files.
  - Simulated scans: 98.58% overall, 95.56% on line items.
  - Synthetic data only; see `docs/OCR_BENCHMARK.md`.
- **Tally export:** vouchers built from approved invoices (rate-wise ledgers, round-off, inventory or
  accounting mode) and written into copies of the supplied template. Each workbook is verified before release,
  then packaged with an exceptions report, a masters-required list and a manifest.
- **Local API service:**
  - first-run setup; Argon2id auth with lockout, TOTP and recovery codes; three roles;
  - companies; batches with pause/resume/cancel; persistent job queue with worker threads;
  - review with optimistic concurrency and advisory locks; approve, bulk-approve, reject, exclude, duplicate,
    reopen and retry (with PDF password);
  - exports; hash-chained audit log; dashboard; privacy endpoint;
  - Alembic migrations; backup and restore with checksums; automatic backups.
- **Licensing:**
  - offline Ed25519 licences with grace and read-only on lapse; clock-rollback detection; seat enforcement;
  - an isolated license-agent service (the only network client); signed update manifests with verified
    downloads.
- **Learning from corrections:** when a reviewer corrects a party field (name, state, PIN) or an item's HSN/SAC
  or unit and approves, the correction is remembered for that supplier GSTIN. A later invoice with the same
  original reading gets the corrected value, marked `learned` with the rule id, and keeps its own reading as
  evidence. Rules are versioned, audited and can be switched off. A rule never overrides a different reading or
  a reviewer's value.
- **Deletion and retention:** Firm Admins can delete a document (record, extracted data, cached pages and the
  stored file once unused) or an export package, with a reason; this works even when the licence has lapsed.
  Optional `IP_RETENTION_DAYS` deletes finished documents and export packages after the set period. Deletions
  are audited without contents.
- **Standalone OCR worker service** for network isolation.
- **Windows packaging:** PyInstaller bundle; WinSW services under virtual accounts with ACLs and firewall rules;
  NSIS installer with upgrade, backup and rollback.
- **CI** (lint, strict types, tests on Linux and Windows, OCR tests, dependency and licence audits); Windows
  build and draft-release workflows with SBOMs; actions pinned by SHA.
- **Network audit tests** (static and dynamic) and a no-telemetry dependency test.
- **Documentation:** architecture, ADRs, privacy architecture, data flow, threat model, network endpoints,
  security whitepaper, deployment and release checklists.

### Known gaps
- Tesseract is not benchmarked.
- No real-invoice benchmark yet; one needs consented, anonymised firm samples.
- Import of generated files into TallyPrime has not been verified. This is a manual release step.
- Backups are not encrypted by the app. Store them on encrypted media.
- Learned rules cover party fields and item HSN/unit only. Ledger and voucher-type mappings stay per company.
- Production licence signing key, code-signing certificate and EULA text must come from Off Manual.
