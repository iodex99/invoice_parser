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
and blurs slightly. It does not simulate photographs, folds, stamps, handwriting or thermal-paper fade.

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

## Next

* A real-invoice benchmark on firm-provided, anonymised samples (scans, phone photos, thermal receipts).
* Tesseract comparison on the same set, once installed on a test machine.
* Timing on the recommended server specification (8+ cores) instead of a 2-core laptop.
