# ADR 0008: Desktop renderer never holds credentials

Status: Accepted (2026-12-07)

## Context

An XSS bug in the renderer could steal a bearer token.

## Decision

The Electron main process keeps the session token and performs all HTTP calls. The renderer reaches it
through a typed, allowlisted IPC bridge (context isolation, sandbox, strict CSP with `connect-src 'none'`).

## Consequences

+ Token theft through renderer XSS is not possible; network egress from the renderer is blocked.
- More IPC plumbing.
