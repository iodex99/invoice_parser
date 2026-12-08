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

The 14 header fields are: document type, invoice number, invoice date, supplier and buyer GSTIN, supplier and
buyer name, line-item count, taxable amount, CGST, SGST, IGST, grand total and original invoice number (credit
notes). Addresses are compared line by line after whitespace and punctuation normalisation. Line items are scored
field by field (description, HSN/SAC, quantity, unit, rate, taxable value) and an item counts as correct only
when every one of its fields matches.

The remaining scan errors are genuine OCR misreads, not parsing faults:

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

The damage seed is the default (31). Engine: commit `5abdbcb`. Machine as above (Intel Core i3-1115G4, CPU
only). Other work shared the CPU, so the times are pessimistic.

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

No scanned page is ever auto-ready unless every critical field was read with OCR confidence of at least 0.9, so
almost every scan goes to review.

### Main set (240 images)

| Damage | Files | Header fields | Line items | Missing | Wrong | Wrong but marked OK | Auto-ready with a wrong value | Auto-ready / review / blocked | s per file |
|---|---|---|---|---|---|---|---|---|---|
| clean scan | 10 | 100.0% | 96.4% | 0 | 1 | 0 | 0 | 0 / 10 / 0 | 8.557 |
| photocopy | 10 | 96.2% | 82.1% | 0 | 11 | 0 | 0 | 0 / 9 / 1 | 8.25 |
| carbon copy | 10 | 96.9% | 89.3% | 0 | 8 | 0 | 0 | 0 / 9 / 1 | 8.417 |
| faded thermal | 10 | 98.8% | 96.4% | 0 | 3 | 0 | 0 | 0 / 10 / 0 | 8.052 |
| fax | 10 | 83.1% | 25.0% | 9 | 39 | 0 | 1 | 1 / 4 / 5 | 10.572 |
| low resolution | 10 | 97.5% | 71.4% | 0 | 12 | 0 | 0 | 0 / 10 / 0 | 15.81 |
| heavy jpeg | 10 | 93.1% | 46.4% | 3 | 23 | 0 | 0 | 0 / 8 / 2 | 17.025 |
| skewed | 10 | 98.1% | 71.4% | 3 | 8 | 0 | 0 | 0 / 8 / 2 | 9.234 |
| sideways | 10 | 98.8% | 96.4% | 0 | 3 | 0 | 0 | 0 / 10 / 0 | 30.039 |
| upside down | 10 | 98.1% | 96.4% | 0 | 4 | 0 | 0 | 0 / 10 / 0 | 22.932 |
| phone photo | 10 | 98.8% | 100.0% | 0 | 2 | 0 | 0 | 0 / 10 / 0 | 8.944 |
| phone photo glare | 10 | 98.8% | 96.4% | 0 | 3 | 0 | 0 | 0 / 10 / 0 | 12.494 |
| hand shadow | 10 | 97.5% | 100.0% | 0 | 4 | 0 | 0 | 0 / 10 / 0 | 12.727 |
| motion blur | 10 | 28.7% | 0.0% | 84 | 49 | 1 | 0 | 0 / 0 / 10 | 127.298 |
| crumpled | 10 | 98.8% | 100.0% | 0 | 2 | 0 | 0 | 0 / 10 / 0 | 12.265 |
| fold crease | 10 | 98.8% | 92.9% | 0 | 4 | 0 | 0 | 0 / 10 / 0 | 11.999 |
| coffee stain | 10 | 98.1% | 100.0% | 0 | 3 | 0 | 0 | 0 / 10 / 0 | 11.799 |
| water damage | 10 | 97.5% | 92.9% | 0 | 6 | 0 | 0 | 0 / 10 / 0 | 12.753 |
| ink smudge | 10 | 98.8% | 96.4% | 0 | 3 | 0 | 0 | 0 / 10 / 0 | 11.712 |
| stamp signature | 10 | 98.1% | 100.0% | 2 | 1 | 0 | 0 | 0 / 8 / 2 | 13.693 |
| handwritten marks | 10 | 96.2% | 82.1% | 1 | 10 | 0 | 0 | 0 / 10 / 0 | 12.657 |
| watermark | 10 | 97.5% | 96.4% | 0 | 5 | 0 | 0 | 0 / 10 / 0 | 12.535 |
| punched torn | 10 | 97.5% | 100.0% | 0 | 4 | 0 | 0 | 0 / 10 / 0 | 12.406 |
| worst case | 10 | 94.4% | 53.6% | 5 | 17 | 0 | 0 | 0 / 6 / 4 | 20.121 |

Mean over the 24 kinds: 94.2% of header fields, 82.6% of line items.

### Other layouts (72 images)

| Damage | Files | Header fields | Line items | Missing | Wrong | Wrong but marked OK | Auto-ready with a wrong value | Auto-ready / review / blocked | s per file |
|---|---|---|---|---|---|---|---|---|---|
| clean scan | 6 | 99.0% | 93.5% | 0 | 3 | 0 | 0 | 0 / 6 / 0 | 10.789 |
| coffee stain | 6 | 100.0% | 100.0% | 0 | 0 | 0 | 0 | 0 / 6 / 0 | 10.114 |
| crumpled | 6 | 97.9% | 93.5% | 2 | 2 | 0 | 0 | 0 / 5 / 1 | 9.717 |
| faded thermal | 6 | 89.6% | 71.0% | 2 | 12 | 0 | 0 | 0 / 5 / 1 | 9.289 |
| fax | 6 | 72.9% | 3.2% | 24 | 32 | 0 | 0 | 0 / 2 / 4 | 11.061 |
| low resolution | 6 | 96.9% | 54.8% | 1 | 16 | 0 | 0 | 0 / 5 / 1 | 8.855 |
| phone photo | 6 | 99.0% | 80.7% | 0 | 7 | 0 | 0 | 0 / 6 / 0 | 10.241 |
| phone photo glare | 6 | 90.6% | 90.3% | 0 | 7 | 0 | 0 | 0 / 6 / 0 | 10.142 |
| skewed | 6 | 100.0% | 93.5% | 0 | 2 | 0 | 0 | 0 / 6 / 0 | 10.276 |
| stamp signature | 6 | 95.8% | 96.8% | 3 | 2 | 0 | 0 | 0 / 6 / 0 | 9.892 |
| water damage | 6 | 100.0% | 80.7% | 0 | 6 | 0 | 0 | 0 / 6 / 0 | 9.715 |
| worst case | 6 | 90.6% | 61.3% | 9 | 12 | 0 | 0 | 0 / 3 / 3 | 12.118 |

Mean over the 12 kinds: 94.4% of header fields, 76.6% of line items.

### What still goes wrong

* **Motion blur** is beyond the reader: 29% of header fields, no complete line item, every invoice blocked. One
  wrong value carries no mark: an IGST of 1,966.20 read as 485.80. The invoice is blocked for other reasons, so
  it cannot be approved in bulk, but the field itself is not flagged. Each blurred page also took about two
  minutes, because every rotation is tried on a page that reads badly everywhere.
* **Fax** pages lose most line items (25% main set, 3% other layouts). A fax often turns the "," or "." in an
  amount into ";" or ":". Such amounts are now left empty for the reviewer instead of guessed, so fewer items are
  complete, but none of them is wrong and marked OK. One fax invoice went to auto-ready with a wrong value: every
  critical field was right, and the wrong value was a full stop OCR added to the end of an item description. A
  description is not a critical field, so it does not hold an invoice back. This case is left as is and is
  counted in the table.
* **Line items are the weak point** on heavy JPEG compression (46%), low resolution (71% and 55%), skew (71% on
  the main set) and the combined worst case (54% and 61%). These rows go to review, where each is shown
  against the highlighted image.
* **Faded thermal paper on the other layouts** (90% header fields, 71% items) and **glare across the dark header
  band** of the designed invoice (91% header fields) lose header values that the classic layouts keep.
* **Turned pages are slow:** about 23 s for an upside-down page and 30 s for a sideways one on this machine,
  because the page is read again after it is turned.
* Apart from the one fax invoice above, **no damaged image was auto-ready.** Every other image went to review
  or was blocked.

## Engine configuration

* Detection: PP-OCRv4 detection (bundled with RapidOCR, Apache-2.0).
* Recognition, primary: PP-OCRv3 English (`models/ocr/manifest.json`, Apache-2.0). It emits real word spaces.
* Recognition, fallback: PP-OCRv4 Chinese/English (bundled with RapidOCR). Lines the English model reads with
  confidence below 0.80 are re-read with it, and the higher-confidence reading wins. This rescues very long
  lines (such as amounts in words) that the English model garbles. Spaces are rebuilt from character gaps.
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
    from 5 (engine 3ac9ad3) to 1, the blurred IGST above. The main set's fax images had 3 before the separator
    fix and none after.

## Next

* A real-invoice benchmark on firm-provided, anonymised samples (scans, phone photos, thermal receipts). The
  damaged-image results above are simulated and say nothing certain about real damage.
* Motion-blurred photos and fax line items, the two weakest cases above.
* Tesseract comparison on the same set, once installed on a test machine.
* Timing on the recommended server specification (8+ cores) instead of a 2-core laptop.
