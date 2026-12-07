# ADR 0007: A separate license-agent process is the only network client

Status: Accepted (2026-12-07)

## Context

Running licence calls inside the API would need outbound network for the process that holds the documents.

## Decision

The license agent is its own Windows service and virtual account. ACLs give it access to `data\license`
only. It exchanges requests and results with the API through files in that folder. Firewall rules allow
outbound HTTPS for it alone.

## Consequences

+ A compromised or buggy agent cannot read documents, and the document services cannot reach the Internet.
- Activation from the UI is asynchronous: file-queue polling, with up to a few seconds of latency.
