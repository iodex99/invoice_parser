# OCR and extraction benchmark

Status: **synthetic data only**. Every number below comes from invoices produced by our own generator
(`tests/synthetic-invoices/generate.py`). They show the pipeline works end to end and catch regressions. They
are **not** a measure of accuracy on real supplier invoices, which vary far more in layout, fonts, print
quality and scanning. A real-world benchmark needs a consented, anonymised set of firm invoices (see "Next").

## How to reproduce

```
python scripts/fetch_models.py                       # build-time: fetch + SHA-256 verify OCR models
python tests/synthetic-invoices/generate.py OUT --count 60 --seed 777 --raster
python tests/synthetic-invoices/evaluate.py OUT              # digital PDFs (text layer)
python tests/synthetic-invoices/evaluate.py OUT --scans      # simulated scans through OCR
```

The scan simulation renders page 1 at 200 DPI, rotates it by up to ±1.5°, adds Gaussian noise, lowers contrast
and blurs slightly. It does not simulate photographs, folds, stamps, handwriting or thermal-paper fade; those are covered by the
damaged-image set below.

## Results (2026-12-07)

Machine: Intel Core i3-1115G4 (2 cores / 4 threads), Windows 11, CPU only, with other applications running
(CPU load was near 100% throughout, so the timings are pessimistic).

| Set | Files | Header fields + totals (14) | Addresses | Line items | Overall | Time per file |
|---|---|---|---|---|---|---|
| Digital PDFs, seed 777 (held out from tuning) | 60 | 100.00% | 100.00% | 100.00% | 100.00% | 0.18 s |
| Simulated scans (OCR), seed 20250401 | 11 | 99.35% | 100.00% | 95.56% | 98.58% | 12.9 s |
| The same scans with PP-OCRv5 (0.4.0, 2026-12-20) | 11 | 100.00% | 100.00% | 100.00% | 100.00% | 11.9 s |

The 14 header fields are: document type, invoice number, invoice date, supplier and buyer GSTIN, supplier and
buyer name, line-item count, taxable amount, CGST, SGST, IGST, grand total and original invoice number (credit
notes). Addresses are compared line by line after whitespace and punctuation normalisation. Line items are scored
field by field (description, HSN/SAC, quantity, unit, rate, taxable value) and an item counts as correct only
when every one of its fields matches.

With PP-OCRv3 the remaining scan errors were genuine OCR misreads, not parsing faults (PP-OCRv5 reads all three):

* `KAV/25-26/0054` read as `KAVI25-26/0054` (the slash taken for an "I").
* `Copper Wire 1.5 sq mm (90 m coil)` lost its closing bracket on two invoices.

We deliberately add no special-case rules for these. Such values carry OCR evidence and confidence, and the
reviewer checks them against the highlighted image region.

### Re-run after the orientation and evidence-geometry fix (2026-12-07, same machine)

The simulated-scan set was evaluated again after defects 11 and 12 below were fixed: identical results (98.58%
overall, the same three misreads). It took 30.5 s per file because other heavy work shared the CPU; upright pages
still take exactly one OCR pass. Two of these scans turned sideways (one clockwise, one anticlockwise) are now
part of the slow test suite and must reach 95% overall with exact GSTINs and grand total; they pass.

## Damaged scans, phone photos and other layouts (2026-12-08)

### What was measured

`tests/synthetic-invoices/degrade.py` turns synthetic invoices into damaged copies: 24 kinds of damage, made
with OpenCV. They imitate what stains, folds, stamps, phones and fax machines do to a page. **They are not
photographs of real damage.** Real damage varies more, and some of it (handwriting over figures, carbon
smudges, thermal paper that has faded for months) will be worse than anything here. Every image goes through the
same pipeline as an upload: file checks, preprocessing, orientation, OCR, extraction, validation and routing.

Two sets:

* **Main set:** 10 single-page invoices in the three original layouts (classic, split tax, compact), each damaged
  in all 24 ways: 240 images.
* **Other layouts:** 6 invoices in three further layouts (a ruled Tally-style bill, a designed invoice with a
  coloured header band, a services invoice with wrapped descriptions), each damaged in the 12 ways most likely in
  practice: 72 images.

```
python tests/synthetic-invoices/generate.py SRC --count 12 --seed 4242
python tests/synthetic-invoices/degrade.py SRC OUT --limit 10 --evaluate --json report.json
python tests/synthetic-invoices/generate.py SRC2 --count 30 --seed 99 --layouts tally_grid,modern,service
python tests/synthetic-invoices/degrade.py SRC2 OUT2 --limit 6 --evaluate --json report2.json \
    --kinds clean_scan,coffee_stain,water_damage,crumpled,phone_photo,phone_photo_glare,faded_thermal,stamp_signature,fax,low_resolution,skewed,worst_case
```

The damage seed is the default (31). Engine: version 0.4.0 (2026-12-20), with PP-OCRv5 English recognition; each kind
was read in a fresh process. The same images were read by commit `222d3ba` with PP-OCRv3 on 2026-12-08; its means are
quoted for comparison, and its full tables are in this file's history (release 0.3.0). A few extraction fixes were
made in between, so not all of the difference is the new model's. Machine as above (Intel Core i3-1115G4, CPU only).
Other work (test suites, the running app) shared the CPU during the first rows, so treat the seconds as pessimistic
and not comparable between rows.

How to read the columns:

* **Header fields:** the mean of the 14 header fields and totals, plus the two addresses, described above.
* **Line items:** an item counts only when its description, quantity, rate and taxable value all match exactly.
  The description is compared strictly, because it becomes the Tally stock-item name.
* **Missing:** fields the reader left empty for the reviewer to type in.
* **Wrong:** fields with a value that differs from the invoice.
* **Wrong but marked OK:** a wrong value with no "uncertain" or "conflict" mark. This is the number that matters
  most: a reviewer is more likely to pass over a value with no doubt attached.
* **Auto-ready with a wrong value:** an invoice routed as ready for bulk approval although some value on it is
  wrong.

The "marked OK" column covers the header fields and totals. For item lines the check is the last column: it counts an
invoice with any wrong value, on a line or in the header.

No scanned page is auto-ready unless every critical field, and every description, HSN/SAC, quantity, rate and amount on
its item lines, was read with OCR confidence of at least 0.9 and nothing was flagged.

### Main set (240 images)

| Damage | Files | Header fields | Line items | Missing | Wrong | Wrong but marked OK | Auto-ready with a wrong value | Auto-ready / review / blocked | s per file |
|---|---|---|---|---|---|---|---|---|---|
| carbon copy | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 4 / 6 / 0 | 11.5 |
| clean scan | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 2 / 8 / 0 | 11.4 |
| coffee stain | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 3 / 7 / 0 | 11.6 |
| crumpled | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 3 / 7 / 0 | 10.8 |
| faded thermal | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 2 / 8 / 0 | 10.7 |
| fax | 10 | 94.4% | 96.4% | 1 | 9 | 0 | 0 | 1 / 8 / 1 | 16.0 |
| fold crease | 10 | 100.0% | 89.3% | 0 | 3 | 0 | 0 | 1 / 9 / 0 | 13.3 |
| hand shadow | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 5 / 5 / 0 | 12.5 |
| handwritten marks | 10 | 99.4% | 100.0% | 1 | 0 | 0 | 0 | 3 / 7 / 0 | 11.3 |
| heavy jpeg | 10 | 99.4% | 96.4% | 0 | 2 | 0 | 0 | 0 / 9 / 1 | 14.0 |
| ink smudge | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 6 / 4 / 0 | 13.2 |
| low resolution | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 3 / 7 / 0 | 9.2 |
| motion blur | 10 | 95.0% | 96.4% | 1 | 8 | 0 | 0 | 0 / 9 / 1 | 10.9 |
| phone photo | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 4 / 6 / 0 | 9.1 |
| phone photo glare | 10 | 99.4% | 100.0% | 0 | 1 | 0 | 0 | 1 / 9 / 0 | 9.7 |
| photocopy | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 0 / 10 / 0 | 8.1 |
| punched torn | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 3 / 7 / 0 | 8.1 |
| sideways | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 5 / 5 / 0 | 28.6 |
| skewed | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 3 / 7 / 0 | 8.9 |
| stamp signature | 10 | 98.8% | 100.0% | 2 | 0 | 0 | 0 | 1 / 7 / 2 | 8.3 |
| upside down | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 2 / 8 / 0 | 22.0 |
| water damage | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 1 / 9 / 0 | 8.0 |
| watermark | 10 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 4 / 6 / 0 | 8.0 |
| worst case | 10 | 98.1% | 82.1% | 1 | 7 | 0 | 0 | 1 / 7 / 2 | 8.8 |

| Mean over the 24 kinds | Header fields | Line items | Wrong | Missing | Auto-ready (all correct) |
|---|---|---|---|---|---|
| PP-OCRv3 (`222d3ba`) | 96.5% | 90.0% | 163 | 29 | 2 |
| PP-OCRv5 (0.4.0) | 99.3% | 98.4% | 30 | 6 | 58 |

### Other layouts (72 images)

| Damage | Files | Header fields | Line items | Missing | Wrong | Wrong but marked OK | Auto-ready with a wrong value | Auto-ready / review / blocked | s per file |
|---|---|---|---|---|---|---|---|---|---|
| clean scan | 6 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 0 / 6 / 0 | 9.0 |
| coffee stain | 6 | 100.0% | 96.8% | 0 | 1 | 0 | 0 | 0 / 6 / 0 | 9.0 |
| crumpled | 6 | 97.9% | 96.8% | 2 | 1 | 0 | 0 | 0 / 5 / 1 | 9.0 |
| faded thermal | 6 | 99.0% | 93.5% | 1 | 2 | 0 | 0 | 0 / 6 / 0 | 8.9 |
| fax | 6 | 92.7% | 96.8% | 4 | 4 | 0 | 0 | 0 / 5 / 1 | 10.4 |
| low resolution | 6 | 99.0% | 100.0% | 0 | 1 | 0 | 0 | 0 / 6 / 0 | 10.1 |
| phone photo | 6 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 0 / 6 / 0 | 11.5 |
| phone photo glare | 6 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 0 / 6 / 0 | 11.4 |
| skewed | 6 | 100.0% | 96.8% | 0 | 1 | 0 | 0 | 1 / 5 / 0 | 10.5 |
| stamp signature | 6 | 96.9% | 96.8% | 1 | 3 | 0 | 0 | 0 / 6 / 0 | 10.1 |
| water damage | 6 | 100.0% | 90.3% | 0 | 3 | 0 | 0 | 0 / 6 / 0 | 9.2 |
| worst case | 6 | 96.9% | 77.4% | 3 | 7 | 0 | 0 | 0 / 4 / 2 | 10.1 |

| Mean over the 12 kinds | Header fields | Line items | Wrong | Missing | Auto-ready (all correct) |
|---|---|---|---|---|---|
| PP-OCRv3 (`222d3ba`) | 95.2% | 85.2% | 75 | 25 | 0 |
| PP-OCRv5 (0.4.0) | 98.5% | 95.4% | 23 | 11 | 1 |

### What still goes wrong

* **No wrong value is marked OK and no invoice with a wrong value is auto-ready** on either set. All 59 auto-ready
  images were entirely correct. Before item lines counted towards routing, the new model let one screening scan with
  a wrong description through ("90m" for "90 m"); that is why they count now.
* **Two rows are slightly lower than with PP-OCRv3**, by one line each: line items on fold creases (92.9% before,
  89.3% now) and on coffee stains in the other layouts (100% before, 96.8% now).
* **The combined worst case** (low resolution, blur, stains and skew together) is the weakest for line items: 82.1%
  and 77.4% (67.9% and 61.3% before).
* **Fax** is the weakest for header fields: 94.4% and 92.7% (93.1% and 82.3% before). Names lose or change letters.
* **Motion blur** went from 67.5% to 95.0% of header fields and from 17.9% to 96.4% of line items. The deblurring only
  handles straight-line shake. Real camera shake curves, and a defocused photo is a different blur that is not
  corrected.
* **Stamps and handwriting over a value** can still hide it: the GSTIN or name under them is left empty.
* **Turned pages are slow:** a sideways or upside-down page is read again after it is turned, so it takes about
  twice as long as an upright one.

## Files with several invoices (2026-12-20)

* Digital: two combined PDFs of 12 invoices each, over all six layouts and with one two-page invoice: all 24 invoices
  found with the right pages and numbers (before: TallyPrime-style bills were joined to the invoice before them, and a
  file of only such bills became one invoice). `tests/unit/test_segment.py` covers each layout, copies, monthly bills
  that differ only in number and date, and two suppliers with the same number.
* Scanned: one 9-page file with a copy, a two-page invoice and two bills with the same total: split correctly, except
  two different bills the test had given the same supplier and the same number, which were joined and blocked.
* Two invoices on one page are not separated.

## Engine configuration

* Detection: PP-OCRv4 detection (bundled with RapidOCR, Apache-2.0).
* Recognition, primary: PP-OCRv5 English (`models/ocr/manifest.json`, Apache-2.0). It emits real word spaces. Up to
  version 0.3.0 it was PP-OCRv3 English; the models compared are listed in ADR 0002.
* Recognition, fallback: PP-OCRv4 Chinese/English (bundled with RapidOCR). Lines the English model reads with
  confidence below 0.80 are re-read with it, and the higher-confidence reading wins. Spaces are rebuilt from character gaps.
* Tesseract: supported as an optional engine (`IP_OCR_ENGINE=tesseract`) but **not benchmarked**, because it is
  not installed on the development machine. No comparison with Tesseract has been made.

## Defects found and fixed by this benchmark

1. Words ran together ("TaxableAmount"), because the space-reconstruction threshold was tied to line height.
   We switched to the English recognition model, keeping the old model as a fallback.
2. Deskew was silently skipped on about half the scans. The OpenCV build returns `minAreaRect` angles in
   (-90, 0], and a 1.2° skew came out as -88.8°. The angle is now folded into (-45, 45] under either convention.
3. A GSTIN glued to its label by OCR (`GSTIN/UIN07AAP...`) was missed because of a word-boundary requirement.
4. A "GST %" column made the table parser skip the first item row (it was mistaken for a tax sub-header).
5. Seller and buyer names picked up text from the invoice-details column printed beside them.
6. The buyer address ran on into the item table, and a phone number was taken as an address line.
7. Serial numbers were glued to item descriptions when the "Sl" header was not recognised.
8. Long descriptions were cut at the next column's header position; text columns now end where the next text
   column begins.
9. A quantity printed with its unit ("100 NOS") was lost when the number fell under the Unit column.
10. Two headers OCR'd as one cell ("Rate Taxable Value") hid a column; merged header cells are now split at
    the start of a keyword that belongs to a different column.
11. Evidence boxes on scans were drawn in the coordinates of the processed image (deskewed, resized,
    perspective-corrected or turned) rather than the original page, so highlights were offset on every
    deskewed scan and wrong on turned pages. The preprocessing transform is now recorded and every evidence box
    is mapped back to the page the reviewer sees. Words stay upright for layout analysis.
12. Pages scanned on their side were read as confident vertical text, so the orientation retry never ran and
    every line came out as a column. Orientation is now also judged from word-box shape; a sideways page is
    turned upright and preprocessed again before the final reading.
13. Upside-down pages were read line by line the right way round while their layout stayed inverted, so the title
    came last and table rows read right to left. The OCR's per-line flip is off and the whole page is turned
    instead. Upside-down pages went from 36% to 98% on header fields and from 0% to 96% on line items; sideways
    pages from 54% to 99% and from 36% to 96%.
14. While searching for the right orientation, a poorly read page was re-read line by line on every trial
    rotation. A hard page took several minutes.
15. A document title glued together by OCR ("TAXINVOICE"), a copy marking, a label whose bracket OCR dropped
    ("Buyer Bill to)") and a line of only an invoice number and date were each taken as a party's name.
16. An invoice number whose "/" OCR read as "I" ("KAVI25-26/0054") is marked uncertain with a note. It is never
    silently corrected.
17. A stamp across the end of the item table became an extra item and doubled the taxable amount.
18. The ruled frame of a Tally-style bill was taken for the edge of a photographed page. "Perspective correction"
    then cropped off the title and letterhead. On photos of a designed invoice, the dark header band was cropped
    off with the desk, losing the invoice number, date, GSTIN and supplier name. Header fields on those photos
    went from 90% to 99%.
19. White text on a coloured header band lost characters ("13 May" read as "3 May"). Such bands are inverted to
    dark text on a light ground before OCR.
20. A quantity glued to its unit ("5KGS") fell into the Rate column, and Tally's narrow "per" header merged into
    "Amount" and lost every rate.
21. Wrong values marked OK:
    * an amount whose separator a fax turned into ";" or ":" was cut to its tail ("91;214.00" became a grand
      total of 214.00);
    * a taxable value was summed from misread lines although the printed sub-total disagreed, or with nothing
      printed to confirm it;
    * a credit note took the original invoice's number and date;
    * a company suffix glued to the word before it ("Delta RetailLLP") and the label "Seler" (Seller missing a
      letter) were taken as names.

    Wrong values marked OK on the other-layouts set went from 5 (engine 8901f8c) to 0, and on the main set
    from 5 (engine 3ac9ad3) to 1 (engine 5abdbcb, a blurred IGST). The main set's fax images had 3 before the
    separator fix and none after.
22. Fax pages: isolated black and white specks are removed from black-and-white pages before OCR. Specks no
    larger than a small fraction of the text height go; letters and rules stay.
23. Motion-blurred photos: the blur length and direction are measured from the page (cepstrum, refined to a
    fraction of a pixel) and the page is deblurred (Wiener filter) before OCR. A page with sharp edges, such as
    thick table rules, is not taken for blur. A blurred page took 127 s on average and now takes about 13 s:
    a low-confidence page that already reads as an invoice is no longer tried at every rotation.
24. Amounts OCR misread in a fixed way ("1O0.00", "91;214.00", "1.234.50" for 1,234.50) are repaired, marked
    uncertain and noted with the text as read. Before, they were left empty or cut short.
25. A capital I read for a small l inside a word ("CabIe") is corrected in scanned descriptions, which are then
    marked uncertain.
26. An HSN code that OCR merged into the quantity ("85365090 10") is split off when the item has no HSN of its
    own. When the merged number is exactly HSN-sized and taxable value / rate is a whole number, the quantity
    is taken as taxable value / rate; otherwise the number is split where the rest times the rate gives the
    taxable value. Either way the result is marked uncertain.
27. "IGST" misread as "UGST" on a scan: when it is the only tax head and the invoice is between two states,
    where UTGST is never charged, the amount is moved unchanged to IGST and marked uncertain.
28. A CGST and SGST that differ on a scan are both marked uncertain: one of them was misread, and the reader
    cannot tell which.
29. A party name read by OCR is marked OK only when the GSTIN beside it is valid; otherwise it is uncertain.
30. A taxable value derived from quantity and rate on a scanned page is marked uncertain.

    On engine `94a4d32` both sets have no wrong value marked OK and no auto-ready invoice with a wrong value.
31. Heavily compressed JPEG pages lost their line items (46.4%): upscaling magnified the 8x8 block artefacts
    into specks read as full stops ("Stretch Wrap.Film"), and amounts split. Such a page is now recognised by
    its JPEG ghost: compressing it again at its original quality changes it far less than at the qualities on
    either side, even after a later re-save at a milder quality. It is then smoothed with an edge-preserving
    (bilateral) filter before any warp or resize. The check fires on all 10 heavy-JPEG pages and on none of
    the 230 other pages of the main set; it costs about 0.1-0.7 s per page. Line items 46.4% -> 89.3%,
    header fields 93.1% -> 98.1%, wrong values 23 -> 6.
32. On skewed pages the first item row, once deskewed, sat as close under the table header as a "Rate / Amount"
    sub-header, with its two tax amounts inside the CGST column; it was taken for the sub-header and lost.
    Only rows of titles now count as a sub-header, never rows with figures. "SI" (OCR for "Sl") is recognised as
    the serial-number title. Skewed: line items 71.4% -> 100%, header fields 98.1% -> 100%.

    On engine `222d3ba` both sets still have no wrong value marked OK and no auto-ready invoice with a wrong
    value.

## Next

* A real-invoice benchmark on firm-provided, anonymised samples (scans, phone photos, thermal receipts). The
  damaged-image results above are simulated and say nothing certain about real damage.
* Motion-blurred photos (curved shake, defocus), faxes, and line items on pages with several kinds of damage.
* Photos from real phones through phone capture (`docs/PHONE_CAPTURE.md`), to check the photo advice
  thresholds, which are calibrated on simulated damage only.
* Tesseract comparison on the same set, once installed on a test machine.
* Timing on the recommended server specification (8+ cores) instead of a 2-core laptop.
