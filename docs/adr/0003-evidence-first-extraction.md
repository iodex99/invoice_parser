# ADR 0003: Every extracted value carries evidence; corrections never overwrite

Status: Accepted (2026-12-07)

## Context

Accountants must trust and audit values. Silent fixes to make totals agree hide errors.

## Decision

Every field stores its value, raw text and evidence (method, page, bbox, confidence, rule), plus status and
issues. Validation-derived values are marked `derived`. Reviewer edits go to `user_value` beside the original.

## Consequences

+ Explainable review UI; audit-friendly; learning from corrections is possible.
- Larger JSON per document.
