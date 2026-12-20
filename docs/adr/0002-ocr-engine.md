# ADR 0002: RapidOCR (ONNX) with an English primary model and a multilingual fallback

Status: Accepted (2026-12-07); recogniser changed from PP-OCRv3 to PP-OCRv5 English (2026-12-20)

## Context

Candidates were PaddleOCR via Paddle (heavy runtime), Tesseract (needs installation, weaker on noisy scans) and
RapidOCR (ONNX Runtime, pip-installable, Apache-2.0).

## Decision

RapidOCR with the PP-OCRv4 detector. The PP-OCRv5 English recogniser is primary because it emits real spaces.
The bundled v4 recogniser is a fallback for lines read with confidence below 0.80. Models are SHA-256 pinned
and fetched at build time. Tesseract stays an optional engine.

## Consequences

+ No system install; CPU-only; permissive licences.
- Tesseract has not been benchmarked (not available on the development machine). This is recorded in
  docs/OCR_BENCHMARK.md.

## Change of 2026-12-20: PP-OCRv5 English

Newer models that are free for commercial use, offline and CPU-only were compared on 34 damaged synthetic scans (one
per kind of damage, see `docs/OCR_BENCHMARK.md`), through the whole pipeline and before any other change:

| Recogniser / detector | Header fields | Line items | Wrong values | Wrong but marked OK |
|---|---|---|---|---|
| PP-OCRv3 English / v4 (before) | 94.2% | 91.7% | 28 | 0 |
| PP-OCRv4 English / v4 | 94.5% | 84.2% | 40 | 0 |
| **PP-OCRv5 English / v4 (chosen)** | 98.7% | 97.0% | 7 | 0 |
| PP-OCRv5 English / v5 | 98.0% | 97.0% | 10 | 0 |
| PP-OCRv5 English / v6 small | 99.1% | 97.0% | 6 | 0 |
| PP-OCRv6 small / v4 | 97.2% | 97.0% | 14 | 1 |
| PP-OCRv6 small / v6 small | 98.7% | 95.5% | 10 | 0 |

The v6 detector's gain is one value in 34 scans, too little to justify a third model file. PP-OCRv6 reads 50
languages with one model and confuses "II" with "Il" more often than the English model.

PP-OCRv5 knows symbols that look like plain letters (Greek capitals, one-character Roman numerals, several dashes);
`plain_characters` in `ocr.py` turns them into the letters they look like.

Because scans now read with high confidence, more of them can skip review. Routing used to look only at header fields
and totals; it now also looks at every item line (`weak_lines` in `confidence.py`).

Not tested: docTR and Tesseract. Not considered: cloud services (rule 1), GPL/AGPL projects (rule 7), and large
vision-language models, which need a GPU or minutes per page and can invent text.
