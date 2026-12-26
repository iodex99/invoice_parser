# Phone capture

Paper invoices (a supplier's printed bill, a thermal receipt, a carbon copy from a bill book) can be photographed
with a phone and sent straight to the app, without a scanner. The phone talks only to the firm's own server, over
the office network. Nothing goes through the internet, a cloud service or Off Manual.

## How staff use it

1. On the desktop, open **Upload** and choose **Use a phone…**. A QR code appears. It adds to
   the upload chosen under *Name this upload, or add to an earlier one*, or to a new one named "Phone photos DD-MM-YYYY HH:mm".
2. Connect the phone to the office Wi-Fi and point its camera at the code. The phone opens the capture page; no app
   is installed. When the server's capture address is on Wi-Fi, the steps beside the code name that Wi-Fi network,
   so the phone joins the right one (an office often has a guest Wi-Fi too). The server asks Windows for the name
   locally (the adapter that holds the capture address, then `netsh wlan show interfaces`, or the network profile
   name when Windows withholds the Wi-Fi name without location access). It is not stored or logged. A server on a
   cable, or one where Windows gives no name, shows "Connect the phone to the office Wi-Fi."
3. Photograph the first page of an invoice. Within a second or two the page says whether the photo is good:
   * **Good:** nothing to do.
   * **Usable:** a warning (a little dark, some glare, the phone moved). It will probably read, with some values
     left for the reviewer.
   * **Retake advised:** too dark, out of focus, or the text is too small to read. Tap **Retake**.
4. Add the next page of the same invoice, if it has one, then tap **Send invoice**. Repeat for the next invoice.
5. Tap **Finish and close this code** on the phone, or **Done** on the desktop.

The desktop shows each invoice as it arrives. Invoices are read like any upload. Phone photos are
routed like scans: one is ready for bulk approval only when every critical value was read with high confidence, so
in practice nearly all go under *To check*.

**Choose photos already on the phone** sends photos taken earlier, for example ones a supplier sent on WhatsApp.
One photo or many can be chosen at once. With more than one, the phone asks:

* **Pages of one invoice:** they are added to the invoice on screen, in the order chosen, each with its photo
  advice, and sent together with **Send invoice** (at most 10 pages; any beyond that are left out and the phone
  says so).
* **Separate invoices, one photo each:** each photo is checked and sent at once as its own invoice, one after
  another. The phone then says how many were sent, how many it advises checking on the computer (a retake is not
  possible for a photo taken earlier, so these are sent and marked by the photo check), and any that failed. An
  invoice being put together on screen is left as it is. A code takes at most 50 invoices; photos beyond that are
  not sent and the phone says so.

### Photo advice: what is checked

| Check | Advice | Why |
|---|---|---|
| Brightest tenth of the photo below grey level 100 | Retake: too dark | Text cannot be told from paper |
| Brightest tenth below 140 | Warning: a little dark | |
| Text under 8 px tall | Retake: move closer | Below this the reader fails (calibrated on the low-resolution damage set, whose 9 px text still reads) |
| Text under 11 px tall | Warning | |
| Text edges wider than 0.16 (retake) or 0.13 (warning) of the text height | Out of focus | Photos measuring about 0.13 still read 99% of header fields; about 0.18, 82% (see "Calibration") |
| Straight-line camera shake detected | Warning | It is corrected before reading, but a long shake loses detail |
| A blown-out patch on paper that is not itself white | Warning: glare | Text under a reflection is lost |
| Fewer than 0.5 megapixels | Retake | |

The checks only advise. A photo with a "retake" mark can still be sent; it then goes to review like any other.

## Turning it on (administrator)

Phone capture is **off** after installation. To turn it on, on the server, in an elevated PowerShell:

```powershell
& "C:\Program Files\Invoice Parser\scripts\enable-phone-capture.ps1" -Address 192.168.1.20
```

`-Address` is the server's own address on the office network (from `ipconfig`). The script:

* writes `IP_CAPTURE_HOST` and `IP_CAPTURE_PORT` (default 8766) into `service.env`;
* adds one inbound firewall rule: that TCP port, on that address only, from the **local subnet only**, on
  **private and domain** network profiles only, for the API service only;
* restarts the API service.

`-Disable` removes both. Upgrades keep the setting and recreate the rule.

Only a private address is accepted (10.x, 172.16-31.x, 192.168.x, fd00::/8). The service refuses to start with
`0.0.0.0`, a loopback address, a host name or a public address.

Other settings (in `service.env`):

| Setting | Default | Meaning |
|---|---|---|
| `IP_CAPTURE_IDLE_MINUTES` | 10 | A code made without choosing a time stops working after this long unused (2-60) |
| `IP_CAPTURE_MAX_MINUTES` | 30 | No code works for longer than this; the longest time the desktop offers (5-240) |
| `IP_CAPTURE_TLS_CERT`, `IP_CAPTURE_TLS_KEY` | none | The firm's own certificate for the address, to serve the page over HTTPS |

## Security

### What is exposed on the network

A second listener in the API service, on the configured office address only. It serves:

* `GET /c/<token>`: the capture page (the same static page for every code);
* `GET /c/assets/capture.js`, `capture.css`;
* `GET /c/<token>/state`: whether the code is open, seconds left, the sequence counter, how many invoices were sent,
  and the advice codes for photos waiting on the server;
* `POST /c/<token>/op`: one encrypted request (add a photo, remove a photo, send an invoice, finish). Several
  photos chosen at once are still sent one request at a time.

Nothing under `/api` is reachable there, and no response contains document contents. The main API stays on
`127.0.0.1`. Tests: `tests/integration/test_phone_capture.py` (`test_capture_listener_serves_nothing_else`).

### The QR code

Each code is new and random: a 256-bit token in the address and a separate 256-bit AES key after the `#`. The token
is stored only as a SHA-256 hash; the key is stored sealed with the server's secrets key (as TOTP secrets are), so the
server can open what the phone sends. A browser never sends the part after `#` over the network, so the key reaches
the phone only through its camera. The desktop shows the code as a picture and does not keep the address.

Before the code is shown, the person chooses how long it works: 5, 10, 15 or 30 minutes and so on, up to
`IP_CAPTURE_MAX_MINUTES` (the server refuses anything longer). Someone with two-step sign-in on also enters a fresh
code from their authenticator app, so the QR code, which opens a way into the server, is shown only to them and not
to whoever is at their unlocked desk. That code works once, recovery codes are not accepted here, and wrong codes
count towards the same lockout as signing in: at the limit the account is locked and all its sessions are signed
out.

A code stops working when any of these happens:

* the time chosen for it has passed (a code made without a choice, by an older desktop, stops after
  `IP_CAPTURE_IDLE_MINUTES` unused or `IP_CAPTURE_MAX_MINUTES` in all);
* the desktop window is closed, or **Close the code** / **Finish** is pressed;
* the same person makes a new code;
* five requests fail to decrypt (someone has the address but not the key).

The first phone to use a code is the only one that may use it (by its network address). Photos waiting on the
server when a code ends are deleted.

### Every request is encrypted and authenticated

The phone seals each request with AES-256-GCM under the session key. The authenticated data includes a sequence
number that must increase with every request, so a recorded request cannot be replayed, and two requests with the
same number cannot both succeed. A request that fails to decrypt is refused before anything is read. The format is
defined once in `local_api/capture.py` and `apps/capture-page/src/envelope.ts`; a shared test vector checks that both
produce the same bytes.

The browser's own cryptography (Web Crypto) is switched off on plain-HTTP pages, so the page uses
[@noble/ciphers](https://github.com/paulmillr/noble-ciphers) (MIT, independently audited), bundled into
`capture.js`. Random numbers come from the browser's `crypto.getRandomValues`, which remains available.

### What this protects against, and what it does not

Without a certificate the page itself is served over plain HTTP. Against that background:

| Threat | Protected? |
|---|---|
| Someone on the office Wi-Fi recording traffic (passive) | **Yes.** They see the address's token but neither the key nor any photo. |
| Someone who learns the address (from traffic or a proxy log) and tries to send photos | **Yes.** Without the key nothing decrypts; five tries lock the code. |
| Replaying a recorded request | **Yes.** Sequence numbers are authenticated and must increase. |
| A second phone using a code seen over someone's shoulder | **Mostly.** Only the first phone may use it, and the desktop lists every invoice received; close the code if something unexpected arrives. |
| An attacker who can **alter** traffic on the office network (ARP spoofing, a rogue access point) | **No, not without HTTPS.** They could change the page itself to read the key. Configure `IP_CAPTURE_TLS_CERT` with a certificate the phones trust to close this. |
| The phone itself | Photos are re-encoded on the phone before sending, which drops their metadata (including GPS position). The browser may keep the page address in its history; the code is useless once it ends. The page does not save photos to the gallery (some Android camera apps keep a copy anyway). |

### Audit

`capture.session_started`, `capture.phone_connected` (with the phone's office-network address),
`capture.invoice_received` (document id, number of pages) and `capture.session_ended` (reason). Tokens, keys and
addresses of the page are never written to the audit log (tested).

## What reaches the server

* One page: the photo exactly as the phone sent it (JPEG).
* Several pages: one multi-page TIFF, in the order taken (each page JPEG-compressed at quality 95).

The document's source is recorded as `phone`, with the capture session. It then goes through the same file checks,
reading, validation and review as any upload.

## Calibration and limits

The advice thresholds were set on the synthetic damage set (`docs/OCR_BENCHMARK.md`): every phone-photo kind there
(plain, glare, shadow, crumpled) passes without a retake. Out-of-focus photos were simulated by blurring those photos
by a known amount and reading them (10 photos each):

| Simulated focus | Edge measure (median, range) | Advice given | Header fields read | Line items read |
|---|---|---|---|---|
| As photographed | 0.088 (0.083-0.106) | none | 98.8% | 100.0% |
| Blurred, sigma 2 px at 20 px text | 0.126 (0.105-0.165) | 3 warnings, 1 retake | 99.4% | 89.3% |
| Blurred, sigma 3 px | 0.181 (0.134-0.236) | 4 warnings, 6 retakes | 81.9% | 60.7% |
| Blurred, sigma 4 px | 0.249 (0.175-0.450) | 10 retakes | not measured | not measured |

No value in these runs was wrong while marked OK. **This is simulated damage; real phones and real paper may
behave differently, and the thresholds may need adjusting once real photos are available.**

Not handled:

* **Handwriting.** Bill-book entries written by hand are not read reliably by the OCR models used. Such invoices
  are routed to review with the values left empty or marked uncertain.
* **Curled or folded pages** are not flattened beyond perspective correction. Lay the page flat.
* **Phones outside the office network** cannot reach the server. There is deliberately no internet relay.
* **Browsers:** iOS 14.5 or later and Chrome 91 or later (Android). On older browsers the page stays at
  "Connecting" and nothing can be sent.
