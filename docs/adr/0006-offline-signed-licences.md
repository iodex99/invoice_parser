# ADR 0006: Offline Ed25519 licences; read-only on lapse

Status: Accepted (2026-12-07)

## Context

Licensing must work offline. It must not phone home with usage, and it must never hold data hostage.

## Decision

Licences are Ed25519-signed tokens verified offline against a shipped keyring. States are active, grace,
expired, suspended and others. When not active the app is read-only, with exports and backups still allowed.
Clock rollback is detected with an HMAC-protected high-water mark.

## Consequences

+ No dependency on Off Manual's uptime; privacy-preserving.
- Revocation takes effect only at the next online refresh, or when the paid period ends.
