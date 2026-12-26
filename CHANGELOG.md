# Changelog

All notable changes. Versions follow semantic versioning. Dates are IST.

## [Unreleased]

## [0.8.0] - 2026-12-26

The whole desktop app, made simpler. Nothing it could do has been taken away, and the Excel files are the same.

### Changed
- **A shorter menu:** Home, Upload, Invoices, Export to Tally, Companies. Users, licence and updates, backups, the audit
  log and privacy are together under *Settings*, and *Help* is below them.
- **Home says what to do next**, with one button, and shows every invoice on its way: *Being read → To check → Ready to
  approve → Approved → Exported*.
- **Upload from anywhere:** drop files on any screen. An upload no longer has to be made or named first.
- **Invoices** are sorted into *To check*, *Ready to approve*, *Approved* and *Exported*. *Approve all* takes the clear
  ones together.
- **Checking an invoice:** what needs a look comes first, and values that are not needed (CGST on an IGST bill) are no
  longer asked for. *Set aside…* holds duplicate, not an invoice and rejected.
- **The same GST %, HSN or unit on many lines** is typed once and filled into the others with one click.
- **Exporting is one step:** answer the questions, choose where to save, and the import steps open. With new masters,
  both files are saved together.
- **Lists work alike:** a click opens the row, ⋯ holds everything else, and one *Filters* button holds the filters and
  the sort order.
- **Plain words** throughout, in the app, its messages, the guides and the user guide.

### Added
- **GST rates that do not give the tax charged are pointed out**, when the lines carry a rate and no tax of their own.

### Fixed
- **The app no longer slows the computer down.** Blurred backgrounds and animations that never stopped kept a computer
  without a graphics card busy, even when nothing was happening.
- **Dialogs are no longer cut off** inside the screen they were opened from.
- **With a lapsed licence**, exporting approved invoices, managing users and taking backups work in the app too, as the
  guide says. The server always allowed them.
- **The amount in words** no longer starts with a stray bracket.

## [0.7.2] - 2026-12-25

### Added
- **A supplier whose latest bills go to another ledger or godown is pointed out early**, from three bills on. The
  setting changes by itself only after bills of five different days over a month or longer, as before.

## [0.7.1] - 2026-12-25

A fresh review of 0.7.0 found the problems below. Use 0.7.1 instead of 0.7.0.

### Fixed
- **Recent bills never switch a company-wide setting.** In 0.7.0 five bills in a row, such as a month-end batch of
  service invoices, could turn off stock items for every bill and change the sales ledger and voucher type. Such a
  change is now only told. A supplier's ledger is followed after bills of five different days over a month or longer.
- **TDS is not switched off by bills under the limit**, neither by a reading nor by *Follow Tally*.
- **A return to the purchase ledger or the usual godown is applied**, not only announced. *Follow Tally* to the purchase
  ledger no longer lets the bill's SAC decide.
- **A ledger added by hand in the app is not taken for deleted in Tally**, so a supplier's ledger chosen in review stays.
- **Masters and transactions read one after the other** no longer mark the settings as chosen by hand.
- **A ledger chosen for every GST rate** is not bypassed by new ledgers for single rates.
- **At a year end** (*Purchase* renamed, a new *Purchase* made) the setting stays with the new ledger, and suppliers seen
  for the first time get the new one too.
- **An answer given against what the files proposed is kept**, also when it is what every company starts with (*Amounts
  only*, TDS *when paying*).
- **Old ledgers per GST rate end** once the bills of that rate go to one ledger.
- A godown deleted in Tally does not come back from past bills.
- Reading Inventory Masters alone keeps what is known of the ledgers, and Accounting Masters alone what is known of the
  items (units, GST rates).
- *Reload latest* in the company form drops the Tally files read there and asks for them again.
- A party's past is taken from within a year of the bill's own date, and its dates are shown.

### Added
- **Names deleted in Tally but still used in the settings are listed**, and bills not approved yet that would use them
  are held for review (`gone_from_tally`) until that is settled.
- **Every setting a reading changes is listed** with its old value.

## [0.7.0] - 2026-12-25

### Fixed
- **Names changed in Tally are followed.** In 0.6.0, after a ledger or supplier was renamed in Tally, reading the files
  again could bring the old name back into the settings from the bills read before, and exports then used a name Tally
  no longer had. Masters are now followed by Tally's own ids: settings, choices, past bills and bills not exported yet
  take the new name. Ledgers deleted in Tally are no longer suggested. Companies read by earlier versions have no ids
  yet: names gone from Tally stop counting at once, and renames are followed from the next reading on.
- **Two periods read one after the other before saving both count.** Only the last one was kept before.
- A company's only purchase (or sales) ledger is used for every bill, also when the bills read so far had no GST; it was
  taken as the ledger for exempt bills only.
- Undoing a supplier's ledger in review lets the next reading learn that supplier again.

### Added
- **What the app knows.** Editing a company shows how it books, how many bills in Tally show it, what was chosen here
  and when, where each supplier's bills go, which months were never read, and when newer files are due. *Follow Tally*
  gives a choice back (audit `company.booking_changed`).
- **A change in how the firm works is noticed.** Five or more latest bills in a row going a way that was rare before
  are taken as the new way at once, with a note saying since when.
- **The party's past in review.** Under the entry: how many bills Tally has, their usual size and their ledgers, which
  *Change* offers first. Items Tally does not know offer the party's earlier items.
- **Totals far out of line are held.** A total over five times the party's largest bill of the last year (from five
  bills on) is marked *Needs review*. The value read is not changed.

### Changed
- Ledger settings changed by hand in the company form count as choices made on purpose; reading files again keeps
  them and says where the files differ.
- Migration `0012`: an index, so that a party's past is found quickly among many bills.

## [0.6.0] - 2026-12-21

### Changed
- **The app remembers every Tally file read, not only the latest.** Each past bill now keeps how it was booked, so a
  company's ways (ledgers, a supplier's usual ledger, stock items, godown, voucher types, TDS) are counted from all
  bills read in the last year. Reading one month of transactions adds to the year read before instead of replacing
  what was learned; a period read again still replaces its own bills, and bills over a year old stop counting, so a
  change in how the firm works is followed. Reading the masters again on their own keeps what the bills showed.
- **Choices made on purpose are kept.** Export answers kept as the company's usual way, and a supplier's ledger or a
  party chosen in review, are no longer changed by reading Tally files again; the reading says where the files show
  otherwise, under *Worth a look*.

### Added
- **Bill by bill or on account is learned from the bills** themselves (whether the party's amount was set against a
  bill), not only from the party ledgers' setting. *How this company books* shows it.
- Bills read before are counted beside the transactions read ("with 120 bills read before").

Bills read by earlier versions keep serving to notice duplicates; read the transactions once again to let them count
towards the company's ways.

## [0.5.1] - 2026-12-21

### Fixed
- **A bill that is approved can be exported.** Review now builds each bill's voucher as the export will, so a bill
  the export would leave out (mixed GST rates with no rate per line, IGST with CGST/SGST, entries that do not
  balance) is blocked in review with the same reason, instead of being approved and then left out at export.
- **Rates from the HSN summary.** A bill printed without a GST rate per line, Tally style, takes each line's rate from
  its own HSN-wise tax summary when the summary agrees with the lines. The summary's amounts are also read into the
  right columns when its headings sit left of right-aligned amounts.
- **No empty export file.** When every chosen bill has to be held back, the export says what to fix instead of
  making a file with no vouchers.
- A blank page or a file with no invoice now says "No invoice was found in this file" instead of "A unknown is not an
  accounting voucher"; a quotation, order, challan or statement is named in plain words.

## [0.5.0] - 2026-12-21

### Added
- **Every export asks how the client's Tally takes the bills.** Firms keep Tally differently, so before the file is
  made the app asks, only what matters for the bills in it: which kinds of bill; for goods bills, with stock items
  (Item Invoice, stock moves) or amounts only (Accounting Invoice, for a company that keeps accounts only), never
  chosen for the person; the godown; bill by bill or on account; TDS on purchases; and the voucher type when the
  client has several. The company's usual way is chosen and marked, with the reason from its Tally files. The
  answers apply to that export, or become the company's usual way when asked (audit `company.booking_changed`).
  Each export's details say how its bills were entered. Answers naming a godown or voucher type are checked against
  the client's Tally files.

## [0.4.0] - 2026-12-20

### Added
- **Split / join pages.** When a file's pages were divided into invoices wrongly, *Split / join…* above the page picture
  shows them with *Split here* between two pages and *Join with this invoice* for the one before or after. The pages are
  read again as chosen. Migration `0010`.

### Changed
- **Scans and photos are read by a newer model** (PP-OCRv5 English instead of PP-OCRv3; free, offline, part of the
  installer). On the project's damaged synthetic scans it reads more values correctly and with more confidence; the
  measured figures are in `docs/OCR_BENCHMARK.md`. They are not a measure of real supplier invoices.
- **Item lines count towards *Ready*.** An invoice with a doubtful description, HSN/SAC, quantity, rate or amount on
  any line goes to review and says which line to check. Before, only header fields and totals were looked at.

### Fixed
- **The server could stop when pages were opened at the same moment** (two reviewers, or one reviewer while files were
  being read). The PDF library cannot do two things at once; its calls now take turns.
- **A PDF of many invoices in TallyPrime's usual layout** (the number printed under its label) was read as a single
  invoice. Every page is now read on its own before the file is split.
- **Original, Duplicate and Triplicate copies in one file** had their item lines added together. Copies that follow
  each other are now counted once, and a note on the invoice names the copied pages.
- **Two suppliers' invoices with the same number in one file** were joined.
- **E-invoice QR codes** in a file of many invoices: each is checked against its own invoice, not only the first.
- A symbol that only looks like a letter (a Greek capital, a one-character Roman numeral, a long dash) is read as the
  plain character.

## [0.3.0] - 2026-12-19

### Added
- **A company is set up from two TallyPrime files: masters and transactions** (JSON, read together or one after the
  other). The transactions show how the client books: the sales and purchase ledgers in use, the ledger each
  supplier's bills go to, stock items or amounts only, godown, voucher types and TDS. The form sums it up as *How this
  company books* and asks only what the files do not settle, once, with the usual answer chosen.
- **Bills already in Tally are caught.** The party, GSTIN, number, date and total of each bill read are kept on the
  server. An invoice that matches one goes to review, and the export warns again. Migration `0009`.
- **In Tally, while reviewing:** the voucher exactly as the export will write it. A name Tally does not have can be
  matched to one it has, and a bill, or every bill of that supplier, sent to another ledger. Both are remembered.
- **Masters file with an export.** Ledgers, units, godowns and stock items Tally does not have are written into
  TallyPrime's own *All Masters* template from the reviewed invoices, to import before the vouchers. What it cannot
  create is listed. The import is not verified automatically.
- **Ledgers created in Tally after its file was read** are added by name in the company form (*Tally file*), with
  the ledger's group and, for a party, its GSTIN (which links the party's invoices to it). Exports count them as
  present. An export's import steps have *I've created these in Tally* to note the masters it listed in one click,
  and the ledger name boxes offer the client's ledgers as you type and mark a name its Tally does not have. Reading
  the file again drops the hand-added names it now holds. A name added by hand can be edited (name, group, GSTIN;
  the party link moves with the GSTIN) and keeps the date it was first added. Migration `0008`.
- **Install update shows its progress and restarts the app.** The steps (checking, backing up and installing,
  restarting) are shown as the server's update task reports them, through the minutes when its services restart.
  The app then restarts as the new version. Each version of the desktop app is installed in its own folder
  (`app-<version>`), because Windows does not let a running program be replaced: before, an update installed while
  the app was open could not replace the app. Colleagues with the app open are offered *Restart now*. The release
  build stamps its version into the desktop app.
- **Phone capture names the Wi-Fi to join.** Beside the QR code, the first step names the Wi-Fi network the
  server's capture address is on (for example "Connect the phone to the Wi-Fi *Sharma & Co Office*"), so the phone
  is not left on a guest network or mobile data. Windows is asked on the server itself; the name is not stored or
  logged. When the server is on a cable or Windows gives no name, the general wording stays.
- **The company list at the top refreshes** when it is opened, when the window is used again, and every minute, so a
  company created by a colleague appears without signing in again.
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
- **Desktop client (Electron + React):** the full review workflow over a token-isolated, allowlisted IPC bridge
  to the local API; loopback only, `connect-src 'none'`, sandboxed renderer, Electron fuses, no telemetry or
  auto-update.
- **Easier to use, for every role:**
  - Dashboard: a getting-started checklist for each role and a "Next up" list with direct actions.
  - Queue: search by file, invoice number, GSTIN, party or amount (`/`), sorting, counts on the status
    filters, a clear "Possible duplicate" badge.
  - Upload by dragging files onto the Batches screen. Paths come only from real dropped files (resolved in
    the preload), and the main process re-checks each one. A dated batch is created when none is open.
  - Review: "Next to check" (N / Shift+N) steps through the fields that still need a look.
  - Review: add a line the reader missed, or remove one that is not an item (a sub-total, a note). A removed
    line keeps what was read and its evidence, can be restored, and is ignored by checks, exports and learning.
    Each change is audited.
  - Tally ledger names are edited in a form, with a preview of rate patterns; raw JSON remains as an
    advanced view.
  - A Help & glossary screen; a readable audit log, with filters by area.
  - Control plane: a "Needs attention" list (renewals due, overdue, suspended, installations gone quiet);
    dates shown as DD-MM-YYYY.
- **Plan kinds (control plane):** recurring, one-time (no end date or a fixed term; every update or N months of
  updates with an optional updates-renewal price) and free (no end date or a trial term). Optional one-time setup
  fee per plan, overridable or waivable per firm, added once to the first payment link. Subscriptions can start
  on the first payment. Offline licence files (`.ipl`) for servers without internet access.
- **Licences without an end date and an updates period:** `valid_until` may be null, new `updates_until`. Agents
  before 0.2.0 are told to update (426 `agent_too_old`) instead of receiving a licence they cannot read. Refresh
  enforces `min_supported_version` (426 `update_required`) only for releases the firm's licence includes.
- **Install update from the app (0.2.0):** the agent downloads only releases the licence includes. A Firm Admin
  starts the install from the Licence screen. A SYSTEM scheduled task re-checks the file (SHA-256, size,
  Authenticode, same signer), backs up and runs the installer silently. The result is shown in the app.
- **Installer:** one file with a Licence page (server URL, optional key) that queues the first activation,
  `/LICENSEKEY=` for silent installs, a finish page that opens the app, and the app version stamped into the
  services. Upgrades keep settings and skip the setup pages.
- **Queue API:** `GET /api/documents` takes `q`, `sort` and `order`, and returns per-status `counts`.
  `GET /api/dashboard` returns onboarding facts.
- **Installer smoke test** in the Windows build (install, health, loopback binding, firewall, upgrade,
  uninstall). A real CycloneDX SBOM for the desktop app's JavaScript and Electron runtime.
- **Control plane (Next.js + Prisma):** licence activation/refresh and signed release manifests; Razorpay test
  mode with signature-verified, idempotent webhooks; admin portal with TOTP; GST invoices. Refuses to start
  with a live Razorpay key unless explicitly authorised.
- **Billing engine:** integer-paise pricing, IST periods, seat and plan proration, GST split.
- **Cross-language licence vectors:** tokens signed by the control plane are verified by the firm-side agent.
- **Standalone OCR worker service** for network isolation.
- **Windows packaging:** PyInstaller bundle; WinSW services under virtual accounts with ACLs and firewall rules;
  NSIS installer with upgrade, backup and rollback.
- **CI** (lint, strict types, tests on Linux and Windows, OCR tests, dependency and licence audits); Windows
  build and draft-release workflows with SBOMs; actions pinned by SHA.
- **Network audit tests** (static and dynamic) and a no-telemetry dependency test.
- **Documentation:** architecture, ADRs, privacy architecture, data flow, threat model, network endpoints,
  security whitepaper, deployment and release checklists.
- **Redesigned desktop interface:**
  - a new design system with light and dark themes (follows Windows, or set it under the account menu);
  - a collapsible icon sidebar with live counts, a company switcher and an account menu;
  - a command palette (Ctrl + K) that jumps to any screen, runs common actions and searches invoices by number,
    party, GSTIN or amount, on this server only;
  - a dashboard with a "next up" card, figures that open the matching queue, a stage bar showing where every
    document stands, processing status and recent batches;
  - a split sign-in screen, clearer badges, tables, review panels, dialogs and notifications. System fonts only;
    nothing is loaded from the network.
- **Control plane restyled** to match: gradient header with the current section marked, stat tiles, dark mode
  that follows the operating system, and a new sign-in page.

- **Phone capture for paper invoices** (off by default; `docs/PHONE_CAPTURE.md`, ADR 0009):
  - *Photograph with phone…* in Batches shows a QR code made for that session only. It works for one phone,
    expires after 10 idle minutes or 30 in all, and closes with the dialog;
  - a phone on the office Wi-Fi opens a small page (no app) and sends photos straight to the firm's server, each
    request encrypted with a per-session key (AES-256-GCM) carried only in the QR code, replay-protected;
  - each photo is checked on the server (too dark, too far, out of focus, camera shake, glare) and the phone
    advises a retake; several pages become one document; the document's source is recorded as `phone`;
  - photos already on the phone can be chosen several at once, as the pages of one invoice or as one invoice
    each (sent one after another, with a summary of what was sent and what to check);
  - a separate listener on one private office address, serving only the capture page; the main API stays on
    loopback; `enable-phone-capture.ps1` turns it on and adds a local-subnet firewall rule; optional HTTPS with
    the firm's certificate; audit records for every session.

### Added (company setup)
- **Fill a company from TallyPrime:** choose the client's *All Masters* JSON export in the company form. Read on
  the firm's server, it fills the GSTIN, state, PAN and the ledger names (sales/purchase local, interstate and
  exempt, rate-wise names as `{rate}`/`{half}` templates, CGST/SGST/IGST, round-off, voucher types, units, and
  party ledgers by GSTIN). Ambiguous cases are left to the user with a note. The master names are kept with the
  company (migration `0005`), and each export lists the masters it needs that are not in the client's Tally.
- Interstate sales/purchase ledgers can be named per rate with `sales_interstate:<rate>` overrides. A
  `sales:<rate>` override no longer names an interstate sale when an interstate ledger is set.
- **Several Tally masters files at once:** besides *All Masters*, the parts TallyPrime exports (Accounting,
  Inventory, Statutory and Payroll Masters) can be chosen together and are read as one; a master in more than one
  file is taken once. The form lists each file read and notes what is missing (no ledgers, no GST registration,
  no inventory). A transactions export is refused with a reason.
- **What each masters file added:** each file read is listed with how many of its masters are used, how many were
  already in an earlier file, and the rest (kinds no invoice needs, such as income-tax slabs). The form and the
  how-to guide recommend the *All Masters* export, which holds every part plus the GST registration.
- **GST rate check against Tally stock items:** the GST rate of each stock item (its own, or its stock group's
  up the tree) is kept with the company when masters are read. An invoice line matched exactly to a stock item
  (by name, by the stock-item mapping, or by an HSN whose items all share a rate) whose rate differs gets a
  `tally_rate_mismatch` warning and needs review; the line's value is never changed. Items whose rate comes from
  a GST classification are not checked. Companies read before this change need their masters read again.
- **More read from the Tally masters:** GST classifications (items and ledgers that use one take its rate and
  HSN/SAC), SAC codes on expense ledgers (`purchase_ledger_by_sac`: a service line goes to that ledger), the
  export sales ledger (names with *export*, *LUT* or *bond*), TDS natures of payment joined with Tally's TDS rate
  masters (section, rates with and without PAN, threshold), party deductee types and PANs, and party ledgers kept
  in a foreign currency.
- **TDS on purchase bills (opt-in, `deduct_tds`):** the TDS duty ledger is credited and the party credited net,
  rounded to the rupee, with the section and base in the narration. Under the threshold, an unclear rate or a
  missing nature gives a warning and no TDS. The template's TDS detail columns are not filled.
- **Reverse charge:** written to the template's *Applicable for Reverse Charge* column. Under reverse charge a
  missing supplier GSTIN is a warning (the supplier may be unregistered), not an error.
- **Foreign-currency parties:** vouchers for a party ledger kept in another currency are excluded with a reason;
  the template has no currency or exchange-rate column.

### Added (security and help)
- **Two-step sign-in required per user:** a Firm Admin ticks *Required* for a person in the user list (or when
  creating or editing them). Until it is set up that person can do nothing else, and they cannot turn it off
  (migration `0006`).
- **Phone capture:** the person chooses how long the QR code works (up to the server's limit), and with two-step
  sign-in on enters a fresh authenticator code before the QR code is shown. Wrong codes count towards the lockout.
- **How-to guides** under Help (also found with Ctrl + K): setting up a company from Tally, uploading,
  phone capture, review, bulk approval, exporting and importing in TallyPrime, downloads, two-step sign-in,
  users and backups.

- **Who sees which company:** a Firm Admin sees every client company; a User sees only the companies they are
  ticked for (*Users → New user / Edit…*, or *Companies → Edit → Who works on it*), and whoever adds a company sees
  it. Checked on the server for every company, batch, document, file, export, learned-rule, phone-capture and
  dashboard request; other companies answer as if they did not exist. On upgrading, everyone keeps the companies
  they saw before (migration `0007`). Taking someone off a company releases their review locks there and closes
  their phone QR codes for it.
- **Two people on one company:** *Next* opens the next invoice nobody else has open, taking it in the same step,
  and says which ones it passed over and who has them. The queue shows who is reviewing an invoice. After about
  ten minutes without typing or clicking, the review screen lets the invoice go for colleagues (changes are
  already saved); *Continue reviewing* picks it up again. A decided invoice shows who decided it.

### Added (navigation and Tally import help)

- Back navigation: a back arrow in the top bar, Alt + Left and the mouse's back button. From an invoice it returns
  to the list it was opened from, with the same filter, search, batch and sort; stepping through invoices does not
  fill the history. Closing a company form returns to the list; leaving it with unsaved changes asks first.
- Document queue: a Batch filter, and edit and delete on each row.
- Edit and delete are icons on every list (a pencil and a bin), each named when pointed at and to screen readers.
- Batches can be renamed (anyone who uploads) and deleted with their invoices (Firm Admin, with a reason; refused
  while any is being read). Companies can be archived or restored from their row, and deleted with all their data
  by a Firm Admin after typing the company's name. Deleting stays possible when the licence is read-only.
- Tally exports: three steps (make the file, download it, import it) with the next one highlighted. After a
  download the import steps open by themselves: where the file was saved (Show in folder, Copy path), the company to
  open, the missing masters to create first (Copy the list), the menu to use, the voucher count Tally should show,
  ticks kept on this computer, and what to do when Tally reports a problem. The import is still not verified
  automatically, and the steps say so.
- How-tos: "Tally did not import everything" and "Delete a batch, a company or an invoice".

### Added (users)

- **Add several users from Excel or CSV** (Users → Add several users, Firm Admin): a template whose *Companies*
  sheet lists the firm's companies and whose *Read me* explains each column; Role and Require two-step are lists.
  The chosen file is read on the firm's server and every row is shown with its problems (username format or already
  in use, also on another row, empty name, short password, unknown or archived company with the closest name
  suggested). People are created all together or not at all, at most 200 per file. Empty passwords are made by the
  app and shown once with *Copy all*. Each person created is audited.
- **Companies are chosen from a dropdown** with a find box, *Choose all* and removable chips, in New user and Edit
  user.
- **Pay page receipt lines with filters and sorting:** under the receipts, the checkout page lists the lines of
  the firm's latest 50 tax invoices (description, invoice number, line number, date, line total and GST, taken
  from each invoice's stored breakdown) with *Find a line* (descriptions only), an invoice filter, charges or
  credits, and newest or oldest invoice, total or description order. A filtered list shows the total of the
  lines shown.
- **Pay page receipts with filters and sorting:** the checkout page lists the firm's tax invoices (date, invoice
  number, purpose, total and GST only; this order's is marked) with an invoice-number search, a purpose filter, a
  date range and newest, oldest or total order. As with the payment history, it shows no addresses, GSTINs or
  Razorpay ids, and the search matches invoice numbers only. Each filter bar on the page also stays visible while
  a filter is set, so a link carrying one can always be cleared.
- **Pay page order timeline with filters and sorting:** the checkout page shows what has happened to the order
  (created, completed in Razorpay checkout, latest failed attempt, payment received, tax invoice issued) with a
  *Show* filter (everything, payment steps, failed attempts, tax invoice) and oldest or newest first. Two new
  payment columns, `authorizedAt` and `failedAt` (migration `20261215000000_payment_event_times`), record the
  checkout callback and the latest failure; orders from before them show the step with "time not recorded"
  rather than an invented time. No failure codes or Razorpay ids are shown.
- **Pay page payment history with filters and sorting:** the checkout page lists the firm's payments (date,
  purpose, status, amount and invoice number only; this order is marked) with an invoice-number search, status
  and purpose filters and newest, oldest or amount order. Because a checkout link is a bearer link, it never
  shows Razorpay ids, failure codes or other firms, and the search cannot match Razorpay ids.
- **Pay page line filters and sorting:** the public checkout page lists an order's lines with *Find a line*,
  charges or credits and sorting (when the order has more than one line), numbered as on the order, with a
  *Lines shown* subtotal. The tax rows and *Total payable* always cover the whole order and are never filtered.
- **Quote breakdown filters and sorting (control plane):** the GST breakdowns previewed on a firm's page
  (Renewal, Change seats, Change plan) use the same line table as a tax invoice, with the same search, charges or
  credits, SAC and sorting, a *#* and *SAC* column and a *Lines shown* subtotal. Filtering keeps the seat or plan
  quote being previewed. Sections reached by a filter form now stop below the sticky header.
- **Invoice line filters and sorting (control plane):** on a tax invoice's page — search by description or SAC,
  charges or credits, SAC (when there is more than one) and sorting by total or description. Lines keep their
  invoice numbers (new *#* column); a *Lines shown* row totals the visible lines under the unchanged invoice
  total; printing always gives the complete invoice in its original order, without the filter bar.
- **Dashboard filters and sorting (control plane):** *Needs attention* — search, severity (urgent, check,
  upcoming), reason with counts (term ended, suspended, payment overdue, renewal due, installation not seen) and
  sorting by urgency, earliest date or firm; *Notifications to all firms* — search, severity, still showing or
  expired, newest/oldest or most severe first, a new *Shows until* column, and up to 50 rows (was 10).
- **Firm page table filters and sorting (control plane):** Licence keys (search by licence id, last 4,
  installation or version; active or revoked; bound, not bound, or bound but not seen for 30 days; sort by created
  or last seen, never-seen keys last), Payments (as the Payments list, plus an Invoice column), Invoices (year,
  issue dates, kind of tax; number or total) and Notifications (search, severity, still showing or expired, with
  a new *Shows until* column; most severe first). Each table keeps the others' filters and the seat or plan
  quote, and the page returns to the table filtered. The payments, invoices and notifications tables now show up to
  50 rows (was 20, 20 and 10).
- **Control plane list filters and sorting:** Firms (search by name, email, phone or GSTIN; status, plan, state
  and renewal — paid-until date passed, renews within 30 days, paid for longer, no subscription), Payments
  (search including Razorpay ids and invoice number; status, purpose, invoice issued, created from/to) and their
  webhook events (type, outcome), Invoices (financial year, issue dates, CGST + SGST or IGST), Plans, Releases
  (channel, live/superseded/rolled back) and the Audit log (admin or system, action, dates). Each list has sort
  orders and a "Showing N of M · Clear filters" line; filters are in the address, so a filtered list can be
  bookmarked. Dates are IST days; only listed values are accepted.
- **Filters inside other lists:** export *Details* — *Find a master*, a *Kind* filter, *Only those not in
  Tally* and A to Z within each kind (kinds keep Tally's creation order), plus a search and order for the invoices
  left out; the company's *Ledger names* form — *Find a name*, *Show* (filled in or using the standard name) and
  an A to Z order, with matching groups opened; the bulk-user check — search, *To fix* / *Ready* chips with
  counts, and sorting by file order, name, username or role.
- **Review screen filters and sorting:** issue chips by severity with counts and a *Most serious first* / *As
  found* order; *Find a field* and a *Show* choice (*Filled in or flagged*, *Needs a look* — the same fields the N
  key visits — or *Every field*) replace the *Show all fields* tick; line items get a search (description,
  HSN/SAC, unit), *Only lines that need a look* and sorting by invoice order, taxable value (compared in whole
  paise) or description. The field or line being edited always stays shown; focusing a hidden field clears the
  filters.
- **Who is using the seats** (Licence screen, Firm Admin): everyone with their seat (*Holding a seat*, *Signed in,
  idle* or *Signed out*), last activity, earliest live sign-in and the programs signed in from; "N of M seats in
  use"; search by name, username or device, a Role filter, chips with counts, and sorting by seat, last active,
  sign-in time, name or role from a list or the column headings. New `GET /api/license/seats` (Firm Admin only,
  read-only, nothing leaves the server) uses the same rule as sign-in: a seat is a sign-in used within the idle
  time.
- **Help filters and sorting:** the how-to guides have a Screen filter (with counts) and an A to Z order beside
  their search; *Good to know* has its own search over every status, label, term and key, topic chips with counts,
  and an A to Z order within each topic (steps stay in order). Topics with a match open by themselves, and *Clear
  filters* closes them again.
- **Learned corrections filters and sorting:** the list on a company's page now also shows corrections that were
  switched off (greyed, with a *Switched off* badge) and when each was learned; chips with counts (In use,
  Switched off, All; In use by default); search by GSTIN, field, or what was read or corrected; Supplier, Field and
  Learned (today in India, last 7 or 30 days) filters; sort by date, times confirmed, supplier or field, from a
  list or the column headings.
- **User list filters and sorting:** search by name or username; Role and Company filters (a company shows
  everyone who sees it; *No companies yet* finds people still to be given one); status chips with counts (Active,
  Switched off, Two-step on, Two-step not set up, Must change password); sort by name, username, last sign-in, role
  or status from a list or by clicking the column headings.
- **Document queue filters and sorting:** Invoice date (this or last month, quarter or financial year, April to
  March, or chosen dates), Type (purchase, sales, credit note, debit note) and *Possible duplicates only*, with the
  status chip counts following them; *Clear filters* names what is on and undoes it; the File, Date, Total and
  Status headings sort (click again to reverse). `GET /api/documents` takes `date_from`, `date_to` (invoice date,
  both ends included), `category` (repeatable) and `duplicates`. On narrow windows the queue's controls wrap under
  the search box instead of squeezing it.
- **Backup list filters and sorting:** a *Made* column (Automatic, Back up now, Before an upgrade, from the file
  name); search by name or by the date as shown (file names carry UTC times); Created filter; chips with counts by
  how each backup was made; sort by date, size or number of files, from a list or the column headings.
- **Audit log filters and order:** search (every word, in the person, action, record id or details), Area,
  Person and When (today, last 7 or 30 days, or chosen dates as Indian days), newest or oldest first. The service
  does the filtering over the whole log: `GET /api/audit` takes `user`, `q`, `date_from`, `date_to`,
  `order=newest|oldest` and `after_id` (for paging oldest first), and `GET /api/audit/people` lists the usernames
  in the log. The "action code starts with" box is replaced by the search.
- **Export list filters and sorting:** search for a file left out or a ledger or party the export uses; Created
  filter (today in India, last 7 or 30 days); chips with counts for exports ready to import, with something to
  look at, with invoices left out, or not downloaded on this computer; sort by date, invoices exported or invoices
  left out, from a list or the column headings. The "Created" periods are shared with the batch list.
- **Batch list filters and sorting:** search by name; Status and Created (today in India, last 7 or 30 days)
  filters; chips with counts for batches being read, with invoices to review, with problem files or with no files;
  sort by date, name, number of files, invoices to review or status, from a list or the column headings. The list
  now loads the 200 most recent batches (was 100) and says so when there are more. Batch status reads *Open*,
  *Paused*, *Done* or *Cancelled*.
- **Company list filters and sorting:** search by name, other name, GSTIN or PAN; State filter (the state code, or
  the GSTIN's first two digits, now shown with the state's name); *Who works on it* filter for Firm Admins (*Only
  Firm Admins* finds companies no User has yet); Tally setup chips with counts; sort by name, state, Tally setup or
  number of people from a list or by clicking the column headings.
- **Active switch** on each row of the user list; switching someone off asks first and signs them out at once. The
  service now refuses to switch off your own account.

### Changed
- **Company form in three steps** with a progress bar instead of one long form: *Company* (name and GSTIN first;
  the rest under *More details*), *Tally file* (optional, *Skip* without one) and *Ledger names* (folded groups
  with a count; the settings fold the same way). A GSTIN's check character is checked as it is typed. The company
  list shows each company's Tally setup.
- **Help:** the how-to guides are short (at most four one-line steps), and the reference sections fold under
  *Good to know*.
- **Export details as a checklist:** each export says whether it is ready to import or how many things to look at
  (masters not in Tally, documents left out, warnings). Missing masters come first, grouped in the order Tally
  needs them; the full master list is folded away; the TallyPrime import steps are numbered. Master kinds are now
  labelled correctly (they were shown with their raw names).
- **Licence activation** is one card with a choice of online (licence key) or offline (licence file), folded
  away while the licence is active.
- **Roles:** User now does all the daily work (upload, review, approve, Tally export and download, add and edit
  client companies). Users, licence, settings, backups, the audit log and deletion stay with the Firm Admin.
  Reviewer accounts keep working with the User permissions and are shown as User.
- **Licence for staff:** non-admins get only the licence state and dates; the Licence and Privacy screens are
  Firm Admin only. Everyone sees a banner when payment is due (15 days before the end), overdue or read-only.
- **Users list:** Firm Admins can edit a user (name, role, can sign in) and delete one. A user with past work is
  kept for history (signed out, sign-in disabled, username freed); others are removed. Migration `0004`.
- **Tally export is one Excel file** in the Accounting Vouchers template, verified before release, named
  `Tally_<Company>_<DD-MM-YYYY_HHMM>.xlsx`, and downloadable again at any time from the Downloads list.
  Exclusions, warnings and masters required are shown under Details instead of in a separate file. Older ZIP
  exports still download.
- **Dates:** the export date range has a calendar picker (Monday-first, keyboard navigation); typing DD-MM-YYYY
  still works.

### Fixed
- **Tally import merged vouchers:** TallyPrime groups imported rows into vouchers by date, type and number, and
  read a 16-voucher export as 6 broken ones. Voucher Date, Voucher Type Name and Voucher Number are now on every
  row; purchases take the supplier's invoice number; every voucher in a workbook gets a number of its own (a
  repeat gets `-2`, a missing one is generated); the structural check fails a workbook that breaks this.
- **Godown on stock lines:** every stock line now carries a godown, *Main Location* by default (`godown` in the
  ledger settings), so the same layout imports into a company with one godown or several. The masters set it only
  where the primary godown was renamed, and it is checked as a master.
- **Line discounts:** written as the net rate (amount ÷ quantity), since TallyPrime ignored `Discount Amount`.
- **TDS details:** purchase bills with TDS also carry the nature of payment, assessable value and TDS bill
  allocation columns from the template's Read Me (not yet checked in an import).
- The masters reader notes voucher types that number automatically (Tally replaces the file's numbers).
- **Batch-wise stock items** (`batch_items`, from the masters) are exported with a warning: the invoice gives no
  batch, and Tally may hold the voucher until one is entered.
- After a forced password change, the company list stayed empty until the next sign-in; it now loads at once.
- **Place of supply in the Tally export** was copied as printed ("29-Karnataka", "Karnataka (29)"). It is now the
  state's name for the code read from it, as Tally expects; the reading itself is unchanged.
- **Export file name time:** the downloaded workbook was named with the UTC time on a server whose clock is set to
  IST (stored times come back from SQLite without a zone and were taken as local). It is now the IST time.
- **False "possible duplicate" on bills printed from one template:** the visual check compares a 16x16 thumbnail
  of page one, so a supplier's invoices (or a firm's own, from its Tally print layout) all looked alike. Two
  documents read with different invoice numbers and different totals are no longer shown as visual duplicates; a
  re-scan whose number OCR misread keeps its total and is still shown.
- **GST on freight and other charges:** a tax total above the sum of the line taxes by exactly the GST on the
  printed freight, packing or other charges, at one of the invoice's line rates (printed, or shown by a line's own
  tax where the layout has no rate column), is no longer warned about.
- **Party names containing a contact word** ("Galaxy Mobile Distributors", "Vision Contact Lenses"): the word was
  taken for a "Mobile:" or "Contact:" label and the name was skipped. Such a word now counts as a label only at the
  start of the line or before a number, a separator or "No"/"Code"/"Name".
- **Heavily compressed JPEG pages** (a forwarded photo, a "small size" export): the 8x8 block artefacts were
  magnified by upscaling and read as full stops, joining words and splitting amounts. Such pages are now
  recognised from their recompression signature ("JPEG ghost"), even if saved again later at a milder quality,
  and smoothed with an edge-preserving filter before reading. Results in `docs/OCR_BENCHMARK.md`.
- **Line items on skewed pages:** after deskewing, the first item row could sit close enough under the table
  header to be taken for a second header row, and was lost. Only rows of titles now count as a header; rows with
  figures never do. "Sl" read by OCR as "SI" is also recognised as the serial-number column.
- Evidence highlights on scanned pages now line up with the original page (they were in the coordinates of the
  deskewed/resized copy the OCR read).
- Pages scanned on their side are turned upright before extraction; previously they were read as vertical
  text.
- Every role now sees who holds a review lock (display name); two-step sign-in setup shows a QR code.
- The Node SBOM shipped with the installer was empty (the generator could not read the pnpm workspace and
  its errors were ignored). The build now fails instead of releasing an empty SBOM.
- Saving a company without changes no longer writes an audit entry; a change lists only the fields that
  changed.
- Control plane: two concurrent activations from the same installation no longer report "bound to another
  installation", and concurrent refreshes cannot lower the recorded peak seat use.
- A silent install that fails now exits instead of waiting on an error dialog.
- The installer could not set the services' virtual accounts: Windows PowerShell 5.1 drops an empty `""`
  argument, so `sc.exe config … password= ""` was rejected and the install stopped after the first service.
  Found by the installer smoke test. The install now keeps a transcript in `%ProgramData%\InvoiceParser\logs`.
- Line-level problems (for example quantity × rate not matching the amount) were reported against paths the
  review screen did not use, so the cells were not marked and "Next to check" skipped them.

- **Damaged scans and photos** (measured on 24 kinds of simulated damage; see `docs/OCR_BENCHMARK.md`):
  - upside-down pages were read line by line the right way round while their layout stayed inverted, so the
    title came last and table rows read right to left. The OCR's per-line flip is now off and the whole page is
    turned instead. The same fix stops sideways pages being turned the wrong way;
  - while searching for the right orientation, poorly read pages are no longer re-read line by line on every
    trial rotation (a hard page took several minutes);
  - a document title glued together by OCR ("TAXINVOICE") or a copy marking is never taken as a party name;
  - a buyer label whose bracket OCR dropped ("Buyer Bill to)") is no longer read as the buyer's name;
  - an invoice number whose slash OCR read as "I" or "l" ("KAVI25-26/0054") is marked uncertain with a note,
    never silently corrected;
  - a stamp across the end of the item table no longer becomes an extra item (it had doubled the taxable
    amount) or runs into the last item's description; speck punctuation at the ends of descriptions is dropped
    (the raw reading stays as evidence);
  - the ruled frame of a Tally-style invoice was taken for the edge of a photographed page, and "perspective
    correction" cropped off the title and letterhead outside it. A page outline now counts only when what lies
    outside it is darker than the paper;
  - a dark header band at the top of a photographed page was cropped off with the desk, losing the title,
    invoice number, date, GSTIN and supplier name. The outline is now extended over bands holding white text;
  - white text on a coloured header band lost characters ("13 May" read as "3 May"); such bands are inverted
    to dark text on a light ground before OCR;
  - a quantity glued to its unit ("5KGS") fell into the Rate column, and Tally's narrow "per" header merged into
    "Amount" and lost every rate.
- **Wrong values marked OK on faxed, faded and crumpled scans** (found by the damage scoring):
  - an amount whose separator OCR read as ";" or ":" was cut to its tail ("91;214.00" became a grand total of
    214.00). Such a number is now read whole and marked uncertain, with what OCR read kept as evidence;
  - the taxable value was computed from misread lines although the printed sub-total disagreed. When they
    disagree nothing is computed and the mismatch is reported;
  - a credit note whose own number label ("Note #") was not recognised took the original invoice's number and
    date. "Original Invoice No./Date" never fills the document's own number or date;
  - an invoice number and date that OCR placed beside the seller's name were taken as the name;
  - with no sub-total printed, a taxable value summed from misread lines (1,673,659,386.25 on a blurred photo)
    was marked OK. A sum of lines read by OCR is now uncertain;
  - a name whose company suffix OCR glued to the word before it ("Delta RetailLLP") is marked uncertain, and
    "Seler" (the Seller label missing a letter) is no longer taken as the supplier's name.
- **Faxes and motion-blurred photos:**
  - black-and-white pages (fax, black-and-white scanners) are cleaned of single-pixel specks before OCR. A speck
    between two words read as "." ("MCB.32A") and a speck beside a comma turned it into ";";
  - straight-line motion blur (a hand or the page moving during a photo) is detected from the image, measured
    to a fraction of a pixel and removed before OCR. A page with sharp edges along the measured direction is
    left alone;
  - OCR'd amounts and quantities with a letter for a zero ("1Q MTR"), commas read as dots ("1.450.00") or an
    odd separator ("1,966:20") are read and always marked uncertain, with what OCR read kept as evidence;
  - "PaneI" is read as "Panel" (uncertain); an HSN code glued to the quantity ("85362010 12NOS", or
    "48191010100" with the space lost) is split off, the latter only where quantity times rate gives the printed
    amount; an item amount computed from an OCR'd quantity and rate is uncertain;
  - CGST and SGST/UTGST that differ are both uncertain: they are always equal, so one was misread (a blurred
    photo read SGST 928.73 as 92873, marked OK);
  - "UGST" as the only tax head on an invoice between two states is taken as IGST (uncertain): UTGST is only
    charged with CGST, inside one union territory. "Bil to" is a buyer label;
  - a low-confidence page that already reads as an invoice is no longer tried in every rotation; a blurred page
    took up to five minutes;
  - an OCR'd supplier or buyer name is marked OK only when the GSTIN printed with it reads as valid: a cleaner
    fax read "Kaveri Electricais Pvt Ltd" confidently, with nothing on the page to confirm it.
- **Invoice layouts:** HSN tax summaries and "Output CGST" rows are no longer read as items; "Buyer's Order No."
  is not a buyer label; an address is never taken as a name; the supplier name falls back to the letterhead
  (uncertain unless its GSTIN is printed beneath); a bare "Total" counts as the grand total only when the
  amount in words or the arithmetic agrees.
- **Engine edge cases:** percentages and dotted dates are never read as amounts; numbers separated by spaces
  are not merged; glued Dr/Cr and bracketed amounts parse; amounts in words above 99 crore; reference fields
  ("PO No.", "Delivery Challan No.") no longer override the TAX INVOICE title; zero SGST beside CGST is flagged;
  words confirm a total only when equal; reverse-charge totals without tax are a warning; tax on a bill of supply
  is flagged; hex-escaped PDF JavaScript is detected; truncated JPEGs, oversized later TIFF pages and zero-area
  PDF pages are refused; malformed e-invoice QR payloads no longer crash; invoices split from one file are not
  reported as identical-file duplicates of each other.
- **Local API:** amount edits accept only plain or Indian-grouped finite numbers (no NaN, Infinity or
  exponents); yes/no fields refuse other words; TOTP codes work once and wrong second-factor codes count towards
  lockout, also for a sign-in already waiting for its code; paging bounds; the audit filter treats `%` and `_`
  literally; framework errors use the standard error shape; malformed backup manifests no longer crash the
  backup list; bidi control characters are removed from file names.
- **Desktop:** confirming an uncertain amount keeps every decimal (12.345 was saved as 12.35); dialogs and
  approve/reject cannot submit twice; a pending correction is saved before leaving the review screen; Ctrl + K
  shows results only for the current search; a late "signed out" reply for an old session no longer signs out a
  new one; the renderer's request filter refuses `file://` network paths.
- **Control plane:** admin number fields require plain digits; a plan's seat maximum cannot be below its
  minimum; one TOTP code cannot start two sessions; signed Razorpay events that are not handled are
  acknowledged, so retries cannot disable the webhook; the pay page does not offer "Pay" again for an authorised
  payment.
- **Control plane (found by browsing every page with demo data):**
  - a role without a page's permission got an HTTP 500 error page; it now gets a 403 page in the normal layout;
  - an issued tax invoice changed when the firm edited its billing address. Invoices now store the buyer's
    address and Off Manual's supplier details when issued (`SUPPLIER_ADDRESS` is new); existing invoices are
    backfilled with the firm's current address;
  - a paid seat increase or plan change left a scheduled seat decrease in place, so the next renewal dropped
    below what had just been bought. It is now cancelled, with an audit record;
  - the renewal quote for a lapsed subscription named a start date that payment would not use;
  - the start-subscription form defaulted to a plan and seat count it then refused;
  - date-times showed as "6 Dec 2026, 11:00 am" and quote text used ISO dates; both are DD-MM-YYYY (IST);
  - a failed sign-in cleared the email;
  - button labels spilled out of their buttons, totals rows looked like headers, keys and invoice numbers broke
    over several lines, the audit log was wider than the screen, and phones lost the navigation and Sign out;
  - the pay page shows the GST breakdown and says when Razorpay's checkout cannot load.

### Known gaps
- Phone capture has been tested end to end in automated tests (simulated phone requests and the page's own
  encryption code) but **not yet with real phones**, real office Wi-Fi or the Windows Firewall rule on a server.
  Its photo-quality thresholds are calibrated on simulated damage only.
- Tesseract is not benchmarked.
- No real-invoice benchmark yet; one needs consented, anonymised firm samples.
- Import of generated files into TallyPrime has not been verified. This is a manual release step.
- Backups are not encrypted by the app. Store them on encrypted media.
- Learned rules cover party fields and item HSN/unit only. Ledger and voucher-type mappings stay per company.
- The control plane's Prisma repositories (webhooks, invoice numbering, licence activation and refresh,
  dashboard attention) are tested against PostgreSQL 16 in CI, from the committed migration. Admin server
  actions, sign-in and the checkout page are tested only with fakes, and nothing has run against a Razorpay
  test account.
- Control plane: refresh does not enforce `min_supported_version`; a plan change that nets to a credit is shown
  but not applied; a seat increase after an early renewal is prorated for the current period only.
- Desktop: drag-and-drop upload was exercised with real files over the DevTools protocol, but the native
  open/save dialogs have not been exercised in an automated run.
- Production licence signing key, code-signing certificate and EULA text must come from Off Manual.
- Strongly motion-blurred photos are mostly unreadable (see `docs/OCR_BENCHMARK.md`). They are blocked or sent
  to review with a "hard to read" warning, never auto-approved, but the values must be typed in or the page
  photographed again.
- Control plane, needing a migration or a policy decision: payment links never expire; refunds and disputes are
  not processed; an amount-mismatch refusal is recorded only on the webhook event; a late `payment.failed` can
  overwrite an authorised payment; a renewal reactivates a manually suspended subscription; payment fulfilment
  writes no admin audit row; admin sessions have no idle timeout.
- Desktop timestamps use the computer's time zone rather than Asia/Kolkata (correct on Indian machines).
