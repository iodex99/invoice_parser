# Invoice Parser — guide for firm staff

Invoice Parser reads purchase and sales invoices (PDFs, scans, phone photos) on your firm's own server and turns
them into TallyPrime import files. Invoices never leave the server. The app contacts Off Manual only to check
the licence.

The same information is in the app under **Help**.

## Who does what

| Role | Can do |
|---|---|
| **User** | The daily work: upload, review, approve, export to Tally and download the Excel file, add and edit client companies |
| **Firm Admin** | Everything a User can do, plus users, licence, settings, backups, the audit log and deleting invoices, uploads, companies or exports |

**Who sees which company.** A Firm Admin sees every company. A User sees only the companies they are ticked
for, with their uploads, invoices, exports and figures; the others are not shown anywhere, not even in search.
Choose them when you add or change a user (*Settings → Users*), or on the company (*Companies →* the company *→ Who
works on it*).
Whoever adds a company sees it straight away. After upgrading, everyone keeps the companies they saw before.
Taking someone off a company also lets go of any invoice they had open there and closes their phone QR code
for it.

Accounts made as *Reviewer* in earlier versions work exactly like *User*. Users do not see the licence screen;
everyone sees a banner when payment is due (15 days before the subscription ends), overdue, or the app is
read-only, and is asked to tell the Firm Admin.

## Install on the firm's server

You need one file, `InvoiceParser-Server-Setup-<version>.exe`, and a Windows administrator account on the
server. Before running it, right-click it → *Properties* → *Digital Signatures*: the signer must be Off Manual.

**The wizard asks:**

1. The licence agreement.
2. The folder (keep the one shown).
3. *Licence:* the licence server address, already filled in (change it only if Off Manual tells you to), and
   your licence key `XXXX-XXXX-XXXX-XXXX` from the welcome e-mail. The key is optional: without it, activate
   later in the app (*Settings → Licence & updates*). A server without internet access leaves the address empty and imports a licence
   file in the app instead.
4. *Install.* This takes a few minutes: the services are set up, locked down and started.
5. *Finish*, with **Open Invoice Parser** ticked.

**After installing:** Invoice Parser opens with first-run setup. Create the first Firm Admin there, with a strong
password, and turn on two-step sign-in. If you entered a key, the licence usually activates on its own within a
minute of the installation. If *Settings → Licence & updates* still shows no licence after a few minutes (a mistyped key, no internet),
enter the key there again; if it fails there, that screen says why. The installer keeps no copy of
the key.

**Silent install** (for IT, from an administrator command prompt):

```
InvoiceParser-Server-Setup-<version>.exe /S /LICENSEKEY=XXXX-XXXX-XXXX-XXXX
```

`/LICENSESERVER=https://…` sets another licence server. Windows can record command lines in its security log,
so where that is turned on, prefer leaving the key out and entering it in the app.

**Updates.** The licence agent checks for updates once a day, downloads the new installer and checks it
against Off Manual's signed release list. The app then shows that an update is ready. A Firm Admin clicks
**Install update** (*Settings* → *Licence & updates*). A progress bar shows the steps as the server does them:

1. *Checking the update:* the file again (size, SHA-256 and Off Manual's digital signature);
2. *Backing up and installing:* a backup, then the new version. The server's services stop and start again, so
   the app cannot reach the server for a few minutes; the progress bar waits for it;
3. *Restarting Invoice Parser:* the app closes and opens again as the new version. Sign in again.

All settings and data are kept. Colleagues who had the app open (on the server or over Remote Desktop) see a
banner, *Invoice Parser was updated*, with **Restart now**; nothing is lost by finishing what they are doing first.
If the update fails, the progress bar says why and nothing else changes.

You can also update by running the newer `InvoiceParser-Server-Setup-<version>.exe` on the server. An upgrade
skips the folder and licence questions and keeps everything.

**Going back (rollback).** Every upgrade keeps the previous version and a backup made just before it. If the new
version does not work, an administrator runs, on the server:

```
powershell -ExecutionPolicy Bypass -File "C:\Program Files\Off Manual\Invoice Parser\scripts\rollback.ps1" -InstallDir "C:\Program Files\Off Manual\Invoice Parser"
```

This returns to the previous version and to the data as it was just before the upgrade. Work done after the
upgrade is lost, so tell Off Manual support before you run it.

## First day (Firm Admin)

**Home** shows the next step of setting up, one at a time (*⋯ → See all steps* lists them):

1. **Add a client company** (*Companies → New company*). Only the name is needed to begin; *Create now* skips the rest until
   later. The three steps:
   1. *Company:* the name and GSTIN. The state comes from the GSTIN. A GSTIN with a typing mistake is flagged.
      PAN, other names and the rest are under *More details*.
   2. *Tally files* (optional): in the client's TallyPrime press **Alt+E** and export **Masters → All Masters**,
      then **Transactions** (all vouchers, this financial year or the last few months), both as **JSON**. Click
      *Choose Tally files…* and select both. Answer the questions, if there are any. No files? Click *Skip*.
   3. *Ledger names:* names exactly as in the client's Tally. An empty box uses the standard name. Each group is
      folded with a count until opened. *Settings* holds stock items (inventory), bill-wise details and TDS.
   Click *Create company*. Change anything later: click the company in the list.

   **What the two files do.** They are read on this server only.
   * **Masters** say what the client's Tally has: the GSTIN and PAN, ledgers, parties with their GSTINs, stock items
     with rates and HSN, units, godowns, voucher types and TDS rates. The ledger names are filled from them, and
     every export can say which names Tally does not have yet.
   * **Transactions** say how the client books: which sales and purchase ledgers are really used, which ledger each
     supplier's bills go to (a transporter's to *Freight Inward*, a landlord's to *Rent*), with or without stock
     items, the godown, the voucher types, bill by bill or on account, and whether TDS is deducted on the bill. They
     also say which bills are in Tally already.

   *How this company books* sums it up in a few lines. If a line is wrong, change it on the next step. A habit is
   taken only when at least four of every five vouchers agree. Anything less is asked, once, with the usual
   answer already chosen.

   Only one file? The masters alone are enough to start; the app asks a little more. Transactions can be added later
   on their own. If you have the masters in parts (Accounting, Inventory, Statutory, Payroll), select them together.
   The files do not hold the company's name, so type it once.

   **What the app then does with a bill:**
   * a bill that is **in Tally already** is marked *To check* and says which voucher it matches;
   * a total more than five times the party's largest bill in Tally (when there are five or more within a year of this
     bill) is marked *To check*: often a digit or decimal point was misread. If the total is right, approve it;
   * a bill that would use a ledger, voucher type or godown that is no longer in Tally is marked *To check*, until
     another one is chosen;
   * in review, the party's past bills are summed up under the entry: how many, their usual size and the ledgers they
     went to. *Change* offers those ledgers first, and an item Tally does not know offers the party's earlier items;
   * an invoice line whose GST rate differs from the stock item's in Tally is marked *To check*;
   * an expense goes to the supplier's usual ledger, or else to the one for its SAC;
   * with TDS deducted on the bill, purchase bills post TDS rounded to the rupee. Under the limit, or with an unclear
     rate, TDS is left out and a warning says so;
   * bills of a party kept in a foreign currency are left out of the export; enter them in Tally;
   * a bill marked reverse charge is exported with *Applicable for Reverse Charge* set.

   **Read newer files…** on the same step brings the app up to date: every few months, or after many changes in
   Tally. The app remembers every file read: a newer file adds to what was learned before, so a month of odd bills
   does not undo a year (bills over a year old stop counting).
   Transactions of the same period replace those read before. Several periods can be read one after the other before
   saving; all of them count.
   * **Names changed in Tally are followed.** A ledger, party, item, godown or voucher type renamed there gets its new
     name in the settings, in what was learned, and in bills not exported yet. This works from the second reading of the
     masters with this version on; the first one notes which name is which. When a new ledger was made under the old
     name, as at a year end (*Purchase* became *Purchase 2025-26*, and there is a new *Purchase*), bills go to the new
     one, and the app says so.
   * **Names deleted in Tally are pointed out** when a setting still uses them. Bills not approved yet that would use
     them are held; for bills approved before, the export lists the missing names.
   * **A supplier's new ledger is followed** when its bills of at least five different days, over a month or longer, all
     went there. When its last three bills or more go elsewhere but that is too little to go by, the app says so and
     leaves the setting to you. For settings that touch every bill (stock items, the sales and purchase ledgers, voucher types, bill by
     bill) a recent change is only told: a batch of service bills must not switch a company's goods bills. Change the
     setting yourself if it is the new way. TDS stays on while any bill in Tally shows it deducted.
   * **Every setting a reading changes is listed** under *Worth a look*, with what it was before.
   * **Choices made on purpose are kept:** ledger settings changed by hand, export answers kept as the usual way, and a
     supplier's ledger chosen in review. Where the files show otherwise, *Worth a look* says so and leaves the choice
     to you.

   **What the app has learned** (the last tab of a company with Tally files) shows how the company books, how
   many bills in Tally show it (*14 of 16 bills*), what was chosen here and when, and where each supplier's bills go.
   Where a setting and the bills differ, *Follow Tally* takes Tally's way and ends the choice. It also says which
   months were never read and when newer files are worth reading.

   **A ledger created in Tally later.** For a new ledger or two (a new supplier, a new expense head) there is no need
   to export again. Open the company → *Tally files* → *Find a ledger, or add one created in Tally since*: type the name exactly as in Tally, choose what it is (supplier, customer, purchase, expense …) and,
   for a party, its GSTIN, so its invoices go to that ledger. Click *Add*, then *Save changes*. Stock items, units,
   voucher types and godowns are added the same way. *Is it in Tally?* above it searches every name the app knows.
   The same list is reachable from two other places, so there is no need to look for it:
   * *Ledger names:* the boxes offer the client's ledgers as you type. A name the client's Tally does not have is
     marked under its box, with *note it as created* if it was created after the file was read.
   * An export's import steps: once its new masters are in Tally, click *I've created these in Tally*. Later
     exports of that company stop asking for them.
   A name added by hand can be corrected with *Edit* in the *Added by hand* list (a typo, the wrong group, a GSTIN
   added or changed; the party link follows the GSTIN) or taken off with *Remove*; then *Save changes*.
   The app does not check Tally: a name added by hand is taken on your word. After many changes in Tally, read
   newer files instead; a name added by hand that the new file holds leaves the hand-added list when you save.

   **A company added on another computer** appears in the company list at the top without signing in again: the
   list is checked when you open it, when the app window comes back into use, and every minute.

   **Corrections it remembers** (the company → *What the app has learned*): when someone corrects a supplier or buyer
   detail, or an item's HSN/SAC or unit, and approves the invoice, the correction is used again on that supplier's
   later invoices that read exactly the same. *Switch off* stops one.
2. **Ledger names without a Tally file:** in the *Ledger names* step, `{rate}` stands for the full GST rate and
   `{half}` for the CGST/SGST rate; the form shows what each pattern gives at 18%.
3. **Add your team** (*Settings → Users → New user*). Give everyone their own sign-in and choose the companies they work on
   (the list has a find box and *Choose all*). Tick *Require two-step sign-in* for
   anyone who must use it; they set it up at their first sign-in and cannot turn it off. Click a person in the list to
   change it later. Someone already signed in when it is
   required is asked to set it up before they can do anything else.

   **Many people at once:** *Settings → Users → Add several users*. Download the Excel template (or CSV), fill in one person
   per row and choose the file. The Excel template lists your companies on its *Companies* sheet and explains each
   column on *Read me*; write company names separated by `;`, or `All`. Leave *Temporary password* empty and the
   app makes one. Nothing is created until you have seen every row: rows with a problem (a username already in
   use, a company name that does not match, a short password) are marked, and nobody is created until all of them
   are fixed in the file. After *Create*, the temporary passwords are shown once; *Copy all* puts them on the
   clipboard to paste into Excel. If you typed passwords into the file, delete it afterwards.

   **Someone leaving or on leave:** turn their *Active* switch off in the user list. They are signed out at once and
   cannot sign in; their work and companies stay. Turn it on again to let them back. You cannot switch yourself off.

4. **Turn on two-step sign-in** for your account (click your name, top right).
5. **Take a backup** (*Settings → Backups → Back up now*). Automatic backups also run every 24 hours. Copy the backup folder
   to encrypted media off the server.

**Help** has step-by-step guides for each of these tasks and explains every label. **Ctrl + K** finds them by any word
(for example “tally masters” or “phone”).

## Every day

**Home** says what to do next, with one button: *Start checking*, *See and approve*, *Export to Tally*. Below it is every invoice on
its way: *Being read → To check → Ready to approve → Approved → Exported*. Click a number to see those invoices.

1. **Upload.** Drag the files anywhere on the window, or open *Upload* and click *Choose files…*. Reading starts at
   once, and you can carry on with other work. *Name this upload* is optional; it also adds files to an earlier upload.
   **One PDF with many invoices** is fine (up to 500 pages): each invoice gets its own line, an invoice over several
   pages stays together, and Original / Duplicate / Triplicate copies that follow each other are counted once (a note
   on the invoice names the copied pages). Two limits: a page must hold only one invoice, so two small bills scanned
   side by side need a page each; and a faint number on a scan can make the app join or split pages wrongly, which you
   put right while checking (*Split / join…*, below).
   **Paper invoices without a scanner:** *Upload → Use a phone…* shows a QR code. Scan it with a phone on the
   office Wi-Fi (the steps beside the code name the Wi-Fi the server is on, when it is on Wi-Fi), photograph each
   page (the phone says if a photo is too dark, too far or blurred) and tap *Send invoice*. Photos already on the
   phone can be chosen several at a time, as the pages of one invoice or as one invoice each. Before the code
   appears, choose how long it should work; with two-step sign-in on, also enter the current code from your
   authenticator app. The code works for one phone, until its time runs out, and is closed
   when you click *Done*. A Firm Admin must turn phone capture on first; see `docs/PHONE_CAPTURE.md`.
2. **Check.** Click *Start checking* on Home, or an invoice under *Invoices → To check*. The page is on the left, what
   was read is on the right, and what needs a look is said first.
   - *Next to check* (or **N**) goes to the next value that needs a look. Type a correction, or press **Enter** if the
     value is right. Changes save by themselves.
   - Click a value to see where it was read on the page, and what else it could be.
   - **The same GST %, HSN or unit on many lines?** Type it once, then click the button that appears under the line.
     If the rates then do not give the tax the invoice charges, the app says so.
   - **Book as** is the kind of bill: purchase, sales, debit or credit note.
   - **In Tally** shows how the bill will be entered: each ledger with its debit and credit, exactly as the export
     will write it. A name Tally does not have is marked *not in Tally*. If the party or item is there under another
     name, click the suggestion or type the name; the app remembers it for that company. *Change* sends the bill to
     another ledger, for this bill only or for every bill from that supplier.
   - A line that is not an item (a sub-total, a note) can be removed with **×**; it stays under *Removed lines* and can
     be restored. *Add line* types in a line the reader missed (marked **+**).
   - **Two invoices read as one, or one read as two:** click *Split / join…* above the page picture. Click *Split here*
     where the second invoice begins, or *Join with this invoice* for the one before or after, then *… and read again*.
     Do this before correcting values: what was typed on those pages is dropped. An invoice already approved or set
     aside must be reopened first.
   - **Not to be exported?** *Set aside…* asks why: a duplicate, not an invoice, or rejected. It is kept, and can be
     reopened.
   - *Approve* (or **A**) moves on to the next invoice. **?** lists every shortcut.
   - **Two people on one company:** an invoice one person has open says so in the list, and the other cannot change it
     meanwhile. Moving on opens the next invoice nobody else has open. After about ten minutes without typing or
     clicking, the invoice is let go for colleagues; your changes are saved, and *Carry on* picks it up again.
   - The app never guesses: if a value could not be read with confidence, it is flagged for you, not filled in.
3. **Approve the clear ones together.** Under *Invoices → Ready to approve* are the invoices read clearly with nothing
   flagged. *Approve all* takes them together, or tick some first. A quick look is still wise.
4. **Export.** *Export to Tally → Make the Excel file…*. *Only some dates* picks a date range. Answer the questions,
   choose where to save the file, and the import steps open.
   **Every export asks how this client's Tally takes the bills**, because firms keep Tally differently. It asks
   only what matters for the bills in it:
   - *Which bills?* Purchase bills, sales invoices, credit and debit notes, when there is more than one kind. Bills
     left out stay approved for a later export.
   - *Goods bills: with stock items or amounts only?* With stock items (Tally's *Item Invoice*) writes item,
     quantity and rate, and Tally's stock moves. Amounts only (*Accounting Invoice*) writes the ledgers only, for a
     company that keeps accounts only. This is never chosen for you; the company's usual way is marked *usual*, with
     what its Tally files show. With stock items, the godown is asked when the company has more than one.
   - *Party balances:* bill by bill (a new bill reference for each invoice) or on account.
   - *TDS on purchase bills*, when the company's Tally has TDS set up.
   - *Voucher type*, when the client's Tally has more than one of that kind (for example *Purchase* and
     *Purchase GST*).
   The other answers start at the company's usual way. They apply to that export only, unless *Make this the usual
   way* is ticked (it names what would change, and the change is written to the audit log). Click an export to see how its
   bills were entered. The file is in the
   TallyPrime template and is checked against the template rules before it is released. When the bills use names
   Tally does not have, there are two files, saved side by side: the **masters** (those ledgers, units, godowns and stock
   items, filled from the invoices) and the **vouchers**. Import the masters first. Every export stays under *Earlier
   exports* and can be downloaded again at any time. Each says whether it is ready to import or how many things to look
   at first; click it for the list: masters to create in Tally, invoices left out and why, and warnings.
5. **Import into TallyPrime yourself.** As soon as the file is saved, the import steps open: where the file is
   (*Show in folder*, *Copy path*), the client company to open, the masters file to import first (**Alt+O →
   Masters**), then the vouchers file (**Alt+O → Transactions**), both with the mapping template *Default Template*, and the number of
   vouchers Tally should report. Look through the new
   masters in Tally: their groups and tax details come from the invoices. What the file cannot create, such as a
   voucher type or a TDS ledger, is listed for you to create by hand. Tick each step as you go; the ticks are kept on this computer. *If Tally reports
   a problem* lists what usually goes wrong and what to do. Open the steps again any time with *How to import*. **The app cannot see Tally, so this step is not verified automatically.**

**Getting around.** Lists open with a click on a row. Whatever else can be done with a row (rename, archive, delete …) is
in its **⋯** menu, and each list has a search box and one *Filters* button, which also holds the sort order. The back
arrow at the top left (or **Alt + ←**) returns to the previous screen as you left it. **Ctrl + K** finds an invoice (by
number, party, GSTIN or amount) or a screen; the search runs on this server only. Users, licence and updates, backups,
the audit log and privacy are together under *Settings* (Firm Admin). Light or dark: click your name, top right.

Deleting (Firm Admin) is in the ⋯ menu of an invoice, an upload (its invoices go with it), an export or a company
(after typing its name), and asks for a reason, which is kept in the audit log. Archiving a company hides it and keeps
everything.

## What the labels mean

| On an invoice | Meaning |
|---|---|
| To check | Some values are doubtful or there are warnings |
| Must be fixed | Errors (for example totals that do not add up, or lines whose GST rate the bill does not print when it mixes rates) must be fixed before approval |
| Ready to approve | Read clearly, nothing flagged |
| Possible duplicate | Looks like another invoice: the same file, the same supplier and invoice number, or a first page that looks the same. Open it to compare |
| Needs its password | Open it, click *Enter its password…* and type the PDF's password |
| Could not be read | Open it and click *Read it again…*; if that fails too, check that the file opens normally |

On a value: a tick (**clear**), **Check this** (confirm or correct), **Not found**, **Looks wrong** (fails a check such
as the GSTIN check digit), **Two readings** (the invoice shows different values in different places), **Corrected**
(changed by a person; the original reading is kept).

## When something looks wrong

- **Many doubtful values on a scan:** rescan at 300 dpi, flat and straight, in good light.
- **Phone photos:** lay the page flat, fill the screen with it, avoid the shadow of the phone and reflections
  from a lamp. Handwritten bill-book entries are not read reliably; expect to type those values.
- **Wrong voucher type:** check the company's GSTIN under Companies.
- **Tally refuses the import:** import the masters file, create anything else the export lists (click it),
  then import the vouchers again.
- **Tally shows other voucher numbers than the invoices:** the voucher type numbers automatically in Tally. In
  Tally, alter the voucher type and set *Method of Voucher Numbering* to *Manual* before importing.
- **Only vouchers dated 1st, 2nd or 31st are imported:** TallyPrime in Educational mode accepts only those
  dates. A licensed TallyPrime takes every date.
- **Tally says the godown does not exist:** every stock line is placed in *Main Location*, the godown every
  TallyPrime company starts with. If the client renamed it, set *Godown for stock lines* in the ledger settings
  (reading the masters does this) and export again.
- **Read newer Tally files after changing ledgers, items, godowns or voucher types in Tally:** the names in the
  export come from them. The layout of the file is the same for every company.
- **"Service not reachable":** the Invoice Parser service on the server is stopped; ask the Firm Admin.
- **The banner says read-only:** the licence has lapsed past its grace period. You can still view invoices,
  export what is already approved, take backups and delete, but not upload or approve. See *Settings → Licence & updates*.
- **"All N licensed seats are in use" at sign-in:** a seat is held by anyone who used the app in the last 30
  minutes. *Settings → Licence & updates → Who is using the seats* (Firm Admin) lists who holds one. Ask someone to sign
  out, or add seats.

## Privacy and deletion

- A Firm Admin can delete an invoice, an upload (with every invoice in it), an export package, or a whole client
  company with everything kept for it (after typing its name), each with a reason. The audit log records that it
  happened, not what it contained. Older backups still hold it until they are pruned. Deleting works even when the
  licence has lapsed.
- An optional retention period deletes finished documents and export packages automatically
  (`IP_RETENTION_DAYS` on the server; see *Settings → Privacy* in the app).
- The *Audit log* shows every sign-in, change, decision and export; *Check for tampering* checks that no entry was
  altered or removed.
  Search it by name, reason or action, or narrow it by area, person and date; the search covers the whole log.
