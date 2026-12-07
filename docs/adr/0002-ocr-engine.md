# ADR 0002: RapidOCR (ONNX) with an English primary model and a multilingual fallback

Status: Accepted (2026-12-07)

## Context

Candidates were PaddleOCR via Paddle (heavy runtime), Tesseract (needs installation, weaker on noisy scans) and
RapidOCR (ONNX Runtime, pip-installable, Apache-2.0).

## Decision

RapidOCR with the PP-OCRv4 detector. The PP-OCRv3 English recogniser is primary because it emits real spaces.
The bundled v4 recogniser is a fallback for lines read with confidence below 0.80. Models are SHA-256 pinned
and fetched at build time. Tesseract stays an optional engine.

## Consequences

+ No system install; CPU-only; permissive licences.
- Tesseract has not been benchmarked (not available on the development machine). This is recorded in
  docs/OCR_BENCHMARK.md.
