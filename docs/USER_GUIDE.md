# Invoice Parser — guide for firm staff

Invoice Parser reads purchase and sales invoices (PDFs, scans, phone photos) on your firm's own server and turns
them into TallyPrime import files. Invoices never leave the server. The app contacts Off Manual only to check
the licence.

The same information is in the app under **Help & glossary**.

## Who does what

| Role | Can do |
|---|---|
| **User** | The daily work: upload, review, approve, export to Tally and download the Excel file, add and edit client companies |
| **Firm Admin** | Everything a User can do, plus users, licence, settings, backups, the audit log and deleting documents or exports |

Accounts made as *Reviewer* in earlier versions work exactly like *User*. Users do not see the licence screen;
everyone sees a banner when payment is due (15 days before the subscription ends), overdue, or the app is
read-only, and is asked to tell the Firm Admin.

## First day (Firm Admin)

The **Dashboard** shows a getting-started checklist. Work through it top to bottom:

1. **Add a client company** (Companies → New company): its name, GSTIN(s) and state. The GSTIN decides whether
   an invoice is a purchase or a sale for this company. The form goes in five short steps with a progress bar
   (*From TallyPrime*, *Company*, *Tally ledgers*, *Options*, *Review*); click a step to go back to it. Only the
   name is required: ledger names left empty use the standard names, and ledger groups stay folded with a count
   (for example *3 of 5 set*) until opened. A GSTIN with a wrong check character is flagged as you type.
   *Review* lists each step with anything still to look at before *Create company*. The company list shows how
   far each company's Tally setup is.
   **Quickest:** in the client's TallyPrime, *Export → Masters*, Type of Master **All Masters**, format **JSON**,
   then in the new-company form click *Choose masters files…*. All Masters holds everything the other choices
   (All Accounting, Inventory, Payroll and Statutory Masters) hold, plus the company's GST registration, so it is
   the one file to export. If you already have the parts, choose them together and they are read as one; the form
   shows what each file added (for example, Statutory Masters holds income-tax masters that no invoice uses).
   Without the All Masters file the GSTIN is not filled in; type it yourself.
   The files are read on this server and fill the GSTIN, state, PAN
   and the Tally ledger names: sales and purchase (local, interstate, exempt), CGST/SGST/IGST, round-off,
   voucher types, units, and each party's ledger by its GSTIN. Where the file is ambiguous (two possible sales
   ledgers, one GSTIN on two ledgers) nothing is chosen and the form says so. Type the company name, check the
   rest and save. The masters' names are kept with the company, and every export then marks any ledger, stock
   item or unit it needs that the client's Tally does not have yet. The GST rate of each stock item (set on the
   item, or on its stock group) is kept too: an invoice line for that item (matched by its exact name, the stock
   item it is mapped to, or an HSN whose items all share one rate) whose GST rate differs is marked *Needs
   review*, with both rates shown. Nothing is changed; you decide which is right. Read the file again
   (Companies → Edit) after masters or rates are changed in Tally.
   The masters also give: the expense ledger for each SAC set on a ledger in Tally (a courier bill with SAC
   996812 goes to *Courier & Postage*), the export sales ledger, TDS natures of payment with their rates and
   thresholds, and party ledgers kept in a foreign currency. If the masters have TDS set up, the form offers
   *Deduct TDS on purchase bills*: purchase bills for those expenses then post the TDS ledger and the party net of
   TDS, rounded to the rupee. A bill under the threshold, or one where the rate is unclear, is marked *Needs
   review* and posted without TDS. Bills from a party kept in dollars or another currency are left out of the
   export (the template has no exchange-rate column); enter those in Tally. A bill marked *reverse charge* is
   exported with *Applicable for Reverse Charge* set; an unregistered supplier's GSTIN may then be empty, which
   needs review instead of blocking.
2. **Set the Tally ledger names** (Companies → Edit → *Tally ledgers* step), if not filled from Tally above. Use
   the names exactly as they exist in the client's TallyPrime company. `{rate}` stands for the full GST rate and `{half}` for the CGST/SGST rate;
   the form shows what each pattern gives at 18%. Leave a field empty to use the standard name.
3. **Add your team** (Users → New user). Give everyone their own sign-in. Tick *Require two-step sign-in* for
   anyone who must use it; they set it up at their first sign-in and cannot turn it off. The *Required* tick in
   the user list's *Two-step* column changes it later for each person. Someone already signed in when it is
   required is asked to set it up before they can do anything else.
4. **Turn on two-step sign-in** for your account (click your name, top right).
5. **Take a backup** (Backups → Back up now). Automatic backups also run every 24 hours. Copy the backup folder
   to encrypted media off the server.

**Help → How to…** has step-by-step guides for each of these tasks, and Ctrl + K finds them by any word (for
example “tally masters” or “phone”).

## Every day

1. **Upload.** Open *Batches & upload* and drag invoices onto the dashed box, or click *Choose files…*. Files
   go into the open batch (or a new, dated one). Reading starts at once; the progress bar shows how far it got.
   **Paper invoices without a scanner:** *Photograph with phone…* shows a QR code. Scan it with a phone on the
   office Wi-Fi, photograph each page (the phone says if a photo is too dark, too far or blurred) and tap *Send
   invoice*. Photos already on the phone can be chosen several at a time, as the pages of one invoice or as one
   invoice each. Before the code appears, choose how long it should work; with two-step sign-in on, also enter the
   current code from your authenticator app. The code works for one phone, until its time runs out, and is closed
   when you click *Done*. A Firm Admin must turn phone capture on first; see `docs/PHONE_CAPTURE.md`.
2. **Review.** *Dashboard → Next up → Start reviewing*, or the *Document queue*. Use the search box (press `/`)
   to find a file, invoice number, GSTIN, party or amount.
   - Click a field to see where it was read on the page.
   - Press **N** to jump to the next field that still needs a look (uncertain, missing, invalid or flagged).
     The button *Next to check* shows how many are left.
   - Type a correction, or press **Enter** to confirm an uncertain value that is right.
   - A line that is not an item (a sub-total, a note) can be removed with **×**; it stays under *Removed lines*
     and can be restored. **Add line** types in a line the reader missed (marked **+**).
   - **A** approves, **J / K** move to the next / previous document, **?** lists every shortcut.
   - The app never guesses: if a value could not be read with confidence, it is flagged for you, not filled in.
3. **Approve.** *Auto-ready* documents (every key field read with high confidence, nothing flagged) can be
   approved together from the queue. A quick look is still wise.
4. **Export.** *Tally exports → Export approved documents*, then *Download Excel…*. The download is one Excel
   file in the TallyPrime template, checked against the template rules before it is released. Pick the date
   range with the calendar button beside each date, or type DD-MM-YYYY. Every export stays in the *Downloads*
   list and can be downloaded again at any time. Each row says whether it is ready to import or how many things
   to look at first. *Details* opens with that checklist (masters in Tally, documents left out, warnings), then
   the masters to create in TallyPrime first, in the order Tally needs them; the full list of masters the file
   uses is folded below. The documents left out are listed with the reason, and the import steps follow.
5. **Import into TallyPrime yourself.** Create the listed masters first, import, then check Tally's import log
   and the voucher count. **The app cannot see Tally, so this step is not verified automatically.**

**Getting around.** Press **Ctrl + K** anywhere to search invoices (by number, party, GSTIN or amount), go to
any screen or run a common action; the search runs on this server only. The sidebar shows how many documents
wait in each place and can be collapsed to icons (the arrow at its foot). Light or dark: the account menu
(your initials, top right) → *Appearance*, or *System* to follow Windows.

## What the labels mean

| Document status | Meaning |
|---|---|
| Needs review | Some fields are uncertain or there are warnings |
| Blocked | Errors (for example totals that do not add up) must be fixed before approval |
| Auto-ready | Read with high confidence, nothing flagged |
| Possible duplicate | Looks like another document: the same file, the same supplier and invoice number, or a first page that looks the same. Open it to compare |
| Password needed | Use *Retry…* on the document and enter the PDF's password |

Field labels: **OK**, **Uncertain** (confirm or correct), **Missing**, **Invalid** (fails a check such as the
GSTIN check digit), **Conflict** (the invoice shows different values in different places), **Corrected** (changed
by a reviewer; the original reading is kept).

## When something looks wrong

- **Many uncertain fields on a scan:** rescan at 300 dpi, flat and straight, in good light.
- **Phone photos:** lay the page flat, fill the screen with it, avoid the shadow of the phone and reflections
  from a lamp. Handwritten bill-book entries are not read reliably; expect to type those values.
- **Wrong voucher type:** check the company's GSTIN under Companies.
- **Tally refuses the import:** create the masters listed under the export's *Details*, then import again.
- **Tally shows other voucher numbers than the invoices:** the voucher type numbers automatically in Tally. In
  Tally, alter the voucher type and set *Method of Voucher Numbering* to *Manual* before importing.
- **Only vouchers dated 1st, 2nd or 31st are imported:** TallyPrime in Educational mode accepts only those
  dates. A licensed TallyPrime takes every date.
- **Tally says the godown does not exist:** every stock line is placed in *Main Location*, the godown every
  TallyPrime company starts with. If the client renamed it, set *Godown for stock lines* in the ledger settings
  (reading the masters does this) and export again.
- **Read the masters again after changing ledgers, items, godowns or voucher types in Tally:** the names in the
  export come from them. The layout of the file is the same for every company.
- **"Service not reachable":** the Invoice Parser service on the server is stopped; ask the Firm Admin.
- **The banner says read-only:** the licence has lapsed past its grace period. You can still view documents,
  export what is already approved, take backups and delete, but not upload or approve. See *Licence*.

## Privacy and deletion

- A Firm Admin can delete a document or an export package (with a reason). The audit log records that it
  happened, not what it contained. Older backups still hold it until they are pruned.
- An optional retention period deletes finished documents and export packages automatically
  (`IP_RETENTION_DAYS` on the server; see *Privacy & security* in the app).
- The *Audit log* shows every sign-in, change, decision and export; *Verify chain* checks that no entry was
  altered or removed.
