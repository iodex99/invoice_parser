# ADR 0001: Process documents only on the firm's server

Status: Accepted (2026-12-07)

## Context

CA firms handle confidential client financial data, and the product promises zero variable AI cost. Cloud OCR
and LLM extraction would be accurate and easy, but they leak data and charge per page.

## Decision

All document processing runs on the firm's Windows server with bundled open-source models. The processing
services are firewalled from the Internet, and a network audit test enforces it.

## Consequences

+ Privacy by architecture; no per-page costs; works offline.
- Accuracy on hard scans is lower than state-of-the-art cloud models, so review is required more often.
- CPU-bound throughput: about 12–22 s per scanned page on a 2-core laptop. Servers need more cores.
