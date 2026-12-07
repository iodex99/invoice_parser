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

| Set | Files | Field accuracy (14 fields) | Time per file |
|---|---|---|---|
| Digital PDFs, seed 777 (held out from tuning) | 60 | 100.00% | 0.26–1.4 s |
| Digital PDFs, seed 20250401 | 12 | 100.00% | 0.9 s |
| Simulated scans (OCR), seed 20250401 | 11 | 99.31% | 15–22 s per page |

The fields are: document type, invoice number, invoice date, supplier and buyer GSTIN, supplier and buyer name,
line-item count, taxable amount, CGST, SGST, IGST, grand total and original invoice number (credit notes).

The one remaining scan error is a genuine misread: `KAV/25-26/0054` was read as `KAVI25-26/0054` (the slash
taken for an "I"). We deliberately do not add a special-case rule for it. Such values are marked as OCR
evidence for review, and the reviewer compares them against the highlighted image region.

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

## Next

* A real-invoice benchmark on firm-provided, anonymised samples (scans, phone photos, thermal receipts).
* Tesseract comparison on the same set, once installed on a test machine.
* Timing on the recommended server specification (8+ cores) instead of a 2-core laptop.
