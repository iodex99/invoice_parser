# Data flow

## Firm-local (System A)

| # | Step | Data | Stored where | Who can access |
|---|---|---|---|---|
| 1 | Staff choose files in the desktop app | invoice files | — | the signed-in user |
| 2 | Desktop main process streams the files to the API over loopback | file bytes | `data\documents\<company>\..\<sha256>.<ext>` (content-addressed, original bytes unchanged) | API and worker service accounts, Administrators |
| 3 | A job row is queued | ids only | database `jobs` | services |
| 4 | Worker inspects and reads the file | text layer / OCR text in memory | not stored separately | worker |
| 5 | Extraction result with evidence | fields, bboxes, confidence, issues | database `documents.extraction` (JSON) | users with the View permission |
| 6 | Classification, score, duplicate keys | category, evidence, keys | database `documents` | View |
| 7 | Review corrections | `user_value` beside the original | database (original kept) | Review permission; audited |
| 8 | Page images for review | PNG renders | `data\cache\pages` (rebuildable cache) | services |
| 9 | Approval | status, reviewer, time | database; audit log | Approve permission |
| 10 | Tally export | one Tally workbook, and a masters workbook (`<id>_masters.xlsx`) when names are missing in Tally; exclusions, warnings and masters in the database | `data\exports\<company>\<id>.xlsx` (SHA-256 of each recorded) | Export permission; download audited |
| 10a | TallyPrime masters file (company setup) | names of the client's ledgers, parties with GSTINs, stock items, units, voucher types | read in memory on the server; the suggested ledger settings in `companies.ledger_mapping`, the master names with Tally's ids for them in `companies.tally_masters`, and names added by hand afterwards in `companies.added_masters`; staging rows in `tally_master_imports` deleted on use or after a day | Manage Companies permission; audited with counts only |
| 10b | TallyPrime transactions file (company setup, optional) | what the vouchers show about how the client books (which ledger each supplier's bills go to), and for each sales, purchase, credit or debit note: party, GSTIN, number, date and total, and how it was booked (voucher type, ledger, godown and stock item names, rate, TDS, bill by bill) | read in memory on the server; the file is not kept. Habits go into `companies.ledger_mapping`, the bill list into `tally_bills`, replaced when the same period is read again and deleted with the company | Manage Companies permission; audited with counts only |
| 11 | Backups | database dump + documents + exports + keys + licence | `data\backups\*.zip` (manifest with per-file SHA-256) | Backup permission; Administrators |
| 12 | Audit log | who did what, when (no document contents, no secrets) | database `audit_log`, hash-chained | View Audit permission |

Secrets:

* Passwords are stored as Argon2id hashes.
* Session tokens are stored as SHA-256 hashes, and the plaintext token exists only in the desktop main process.
* TOTP secrets and PDF open passwords are encrypted with a Fernet key in `data\keys`.
* Recovery codes are stored as Argon2id hashes and are single use.

## Firm ⇄ Off Manual

Only the license agent talks to Off Manual. It sends the fields listed in `docs/NETWORK_ENDPOINTS.md`, and it
receives signed licences and signed release manifests.

## Off Manual (System B)

The firm's account → subscription → Razorpay order/payment (ids only) → invoice (billing-engine breakdown in
paise) → licence token issued at activation or refresh. Webhooks are verified, and each event is stored once by
its event id so it is processed only once.
