# ADR 0009: Phone capture over the office network, with a QR code per session

Status: Accepted (2026-12-08)

## Context

Many invoices still arrive on paper (bill books, thermal receipts, carbon copies). Firms do not always have a
scanner by every desk, but every member of staff has a phone. Documents must not leave the firm's server
(ADR 0001), so a cloud upload service or a relay on the internet is not an option. The local API listens on
loopback only (S2 in the threat model), so a phone cannot reach it.

## Decision

* An **opt-in second listener** in the API service, bound to one private office-network address
  (`IP_CAPTURE_HOST`). It serves only the static capture page and two routes per session (`/c/<token>/state`,
  `/c/<token>/op`); nothing under `/api`. It is off after installation; a script turns it on and adds a firewall
  rule limited to the local subnet and private/domain profiles.
* **A new QR code per capture session**, made only when a user asks for one. It carries a 256-bit token (stored
  hashed) and, after `#`, a separate 256-bit key that browsers never send over the network. Every request from the
  phone is sealed with AES-256-GCM under that key, with an increasing sequence number in the authenticated data.
* Sessions end after 10 idle minutes, 30 minutes in all, when the desktop dialog closes, when the user makes a new
  code, or after five requests that fail to decrypt. The first phone's address is the only one accepted.
  Photos still waiting when a session ends are deleted.
* The phone re-encodes photos before sending (drops EXIF and GPS). The server checks each photo (dark, too far,
  out of focus, glare) and advises a retake; it never refuses one for quality.
* Photos then enter the normal pipeline as an upload with `source = "phone"`.

## Consequences

+ Paper invoices can be captured without a scanner or an app install, and without the data leaving the office.
+ A code seen on screen is useless after the session ends; a recorded request cannot be replayed or altered.
- One more listening port on the server when enabled. Mitigated by binding to a single private address, the
  firewall rule, a route allowlist and a strict CSP.
- Without HTTPS, an attacker who can **alter** office-network traffic could change the page to read the key.
  Firms that need protection against that configure their own certificate (`IP_CAPTURE_TLS_CERT`).
- Phones must be on the office network; there is deliberately no remote capture.
- The cryptography runs in page JavaScript (`@noble/ciphers`) because Web Crypto is unavailable on plain-HTTP
  pages.

Details: `docs/PHONE_CAPTURE.md`.
