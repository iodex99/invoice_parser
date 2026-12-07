# ADR 0004: Write exports into the firm's own Tally templates, verified

Status: Accepted (2026-12-07)

## Context

Firms supplied TallyPrime sample Excel templates. Generating our own layout risks import mismatches.

## Decision

Copy the audited template (SHA-256 checked), fill only Read-Me-documented columns with values (no formulas),
then re-read and verify each workbook before release. A package that fails verification is not released.

## Consequences

+ Matches what the firm's Tally expects.
- Real Tally import is still a manual verification step. We never claim it was done automatically.
