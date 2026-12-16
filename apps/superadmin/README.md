# Off Manual control plane (`apps/superadmin`)

Off Manual's cloud control plane for Invoice Parser. Staff use it to manage customer firms, plans,
subscriptions, licence keys, Razorpay payments (test mode), GST invoices, notifications and releases.
It also serves the public licensing/update API that firm installations call
(contract: [`docs/LICENSING_PROTOCOL.md`](../../docs/LICENSING_PROTOCOL.md)).

Stack: Next.js 15 (App Router, server components and server actions), TypeScript strict, Prisma 6 +
PostgreSQL, zod, `@invoice-parser/billing-engine` (workspace package) for all money and date maths.

## Privacy boundary

* The public API accepts only the fields in the protocol. Every request schema is zod `.strict()`, so an
  unknown field is rejected with `400`. No endpoint accepts invoice, client or usage data.
* An installation row holds only `installation_id`, the bound licence, `app_version`, last-seen time and
  the reported peak `seats_in_use`.
* Payments store only Razorpay ids, amounts, status and Razorpay's short error code, never card, UPI or bank
  details. Webhook payloads are stored only as a sha256 hash.
* A checkout link (`/pay/<token>`) is a bearer link: whoever holds it sees that order and the firm's payment
  list, limited to date, purpose, amount, status and invoice number, that order's timeline (times of each step
  and the invoice number), and the firm's receipts, limited to invoice number, issue date, purpose, total and GST
  (no addresses or GSTINs), and those invoices' line descriptions and amounts. It never shows Razorpay ids, failure codes
  or other firms, and its search matches invoice numbers only. Each receipt can be downloaded as the PDF tax invoice
  (`/pay/<token>/invoices/<id>`), which is the firm's own invoice with both parties' GSTINs and addresses; an invoice
  of another firm is "not found".
* Licence keys are stored as `sha256(normalised key)` plus the last 4 characters. The plaintext appears once,
  when it is created.

## Setup

```bash
# from the repository root
pnpm install
cd apps/superadmin
cp .env.example .env          # then fill in real values (see below); .env is gitignored
pnpm prisma:deploy            # prisma migrate deploy: applies prisma/migrations to DATABASE_URL
pnpm dev                      # http://localhost:3000
```

The initial migration (`prisma/migrations/20261207000000_init`) was generated from `schema.prisma` with
`prisma migrate diff --from-empty`. After a schema change, run `pnpm prisma:migrate --name <change>` against a
development database and commit the new folder. CI applies the migrations to PostgreSQL 16, checks that the
result matches `schema.prisma` exactly, and runs the database tests in `tests/db` (webhook idempotency,
concurrent deliveries, invoice numbering, licence activation/refresh and concurrent activations). Locally, set `TEST_DATABASE_URL` to a disposable database to run
them; they empty the tables they use.

### First admin user

```bash
# TOTP_ENCRYPTION_KEY and DATABASE_URL must be set
ADMIN_PASSWORD='a long passphrase' node scripts/create-admin.mjs you@offmanual.example superadmin
```

The script prints the TOTP secret and `otpauth://` URI once. Add it to an authenticator app. Sign-in needs the
email, the password and the 6-digit code. After 5 failures the account locks for 15 minutes. Roles:
`superadmin` (everything), `support` (firms, licence keys, notifications), `finance` (plans, billing,
payments, invoices).

### Signing key

```bash
node scripts/gen-signing-key.mjs k2026a
```

The script prints a new Ed25519 keypair. The **private** key goes to stdout only, with a warning on stderr.
Put it straight into the secret store as `LICENSE_SIGNING_KEY_K2026A` (base64 of the raw 32-byte seed) and
set `LICENSE_SIGNING_KEY_ID=k2026a`. Put the **public** key (raw 32 bytes, base64) in the desktop app's
keyring. Ship that release *before* you switch the control plane to the new key id. The same key signs
licences (`IPL1`) and release manifests (`IPM1`). A base64 48-byte PKCS#8 DER private key is also accepted.

### Razorpay (TEST MODE ONLY)

1. In the Razorpay dashboard, switch to **Test Mode** and create API keys (`rzp_test_...`). Set
   `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`.
2. Turn on automatic capture (Settings → Payment capture) so captured payments raise `payment.captured`.
3. Add a webhook to `https://<APP_ORIGIN>/api/webhooks/razorpay` with the events `payment.captured`,
   `payment.failed` and `order.paid`, and a secret. Set the same secret as `RAZORPAY_WEBHOOK_SECRET`.
4. The flow: an admin opens a firm and picks a renewal, a seat increase or a plan change. The amount is
   computed server-side with the billing engine, including GST. The server creates a Razorpay order
   (`POST https://api.razorpay.com/v1/orders`) and shows a one-time checkout link (`/pay/<token>`) to send to
   the firm. The checkout callback is verified with `HMAC-SHA256(order_id|payment_id, key_secret)`. Only the
   signed webhook (`HMAC-SHA256(raw body, webhook secret)`, idempotent on `x-razorpay-event-id`) extends the
   subscription and issues the tax invoice.
5. Test cards and UPI ids are listed in Razorpay's test-mode documentation.
6. The tax invoice stores the buyer's name, GSTIN, billing address and state, and the supplier's name, GSTIN
   and address (`SUPPLIER_NAME`, `SUPPLIER_GSTIN`, `SUPPLIER_ADDRESS`) as they were when it was issued, so an
   issued invoice does not change when the firm or the configuration is edited. Invoices issued before migration
   `20261208000000_invoice_party_snapshot` got the firm's address at migration time and show the current supplier
   configuration.
7. Razorpay is the only way to pay. There is no offline or manual payment: a paid plan starts `pending` and its
   licence works from the day its first payment is captured. Free plans (including trials) need no payment.

### Tax invoice PDFs and downloads for the accountant

* Every tax invoice can be downloaded as an A4 PDF (Invoices, or the invoice's page: **Download PDF**). It is drawn
  on this server with pdf-lib from what the invoice row stored when it was issued: supplier and buyer name, address,
  GSTIN and state, invoice number and date, financial year, place of supply, reverse charge (No), each line's
  description, SAC, taxable value and CGST + SGST or IGST with the rate, the totals, the total in words, and the
  Razorpay payment it was issued for. Nothing is recomputed. The standard PDF fonts cannot draw every script: a
  character they lack is shown as "?" (accents are dropped). The Off Manual logo at the top is embedded in
  `src/lib/invoice-logo.ts`, generated from the dark-lettering brand logo (`off-manual-logo-dark.png`, kept
  outside the repository), trimmed and scaled to 1000 px wide; regenerate that file if the logo changes.
* `SUPPLIER_GSTIN` is checked at start-up: it must be a valid GSTIN (checksum included) and its first two digits
  must equal `SUPPLIER_STATE_CODE`, or the server refuses to start.
* **Invoices → Download for your accountant** gives every invoice of a period: last or this month, quarter or
  financial year (April to March), all invoices, or any dates (From and To, which win over the period). The
  ZIP holds one PDF per invoice, `GST-register.csv` (one row per invoice: number, date, customer, GSTIN, B2B or B2C, place of supply, supply type, SAC, rate, taxable value, CGST,
  SGST, IGST, totals, Razorpay payment id and payment date) and `Summary.csv` (totals: all, B2B, B2C, intra- and
  inter-state). The register alone can be downloaded as a CSV. At most 5,000 invoices per download; each download
  is recorded in the audit log (`invoice.export`, with the period and count).

**Live payments are refused.** If `RAZORPAY_KEY_ID` starts with `rzp_live_`, the server will not start
unless `ALLOW_LIVE_PAYMENTS=true`. Do not set `ALLOW_LIVE_PAYMENTS` without the business owner's
explicit written authorisation.

## Public API

| Endpoint | Notes |
|---|---|
| `POST /api/v1/licenses/activate` | `{license_key, installation_id, app_version}`. `200 {token, server_time}`. `400` for a malformed body or unknown field, `404` for an unknown or revoked key, `409` if the key is bound to another installation, `403 no_subscription` if the firm has no subscription yet, `403 awaiting_payment` while a plan that starts on payment waits for its first payment, `426 agent_too_old` when the licence has no end date and the app is older than 0.2.0, `429` when rate limited. |
| `POST /api/v1/licenses/refresh` | `{license_id, installation_id, app_version, seats_in_use}`. Records the app version and peak seats, then reissues the licence: `active`, or `suspended` if the key is revoked, the firm is suspended or the subscription is suspended or cancelled. `409` if the licence is bound to a different installation. `426 update_required` (with `min_supported_version`) when the app is older than the newest stable release's minimum and that release is included in the firm's updates. |
| `GET /api/v1/releases/manifest?channel=stable&current=0.1.0` | `200 {manifest: "IPM1..."}` for the newest release on the channel that is not rolled back. If the newest release was rolled back, `rollback_to` names the version to return to. `404` if the channel has no release. |
| `POST /api/webhooks/razorpay` | Razorpay webhooks. Signature-verified over the raw bytes. |
| `POST /api/pay/verify` | Checkout success callback from `/pay/<token>`. |

Licence `valid_from` / `valid_until` are 00:00 IST on the start and (exclusive) end of the paid term,
expressed in UTC (`...T18:30:00Z` on the previous day). `grace_days` comes from the firm override, else the
plan, else `DEFAULT_GRACE_DAYS` (15). `valid_until` is `null` for a licence without an end date (one-time or free
plans without a term). `updates_until` is the end of the updates a one-time licence includes, or `null` for every
update. Payload JSON is emitted with sorted keys and no whitespace.

## Plans

Each plan has a kind. Prices are set per plan and can be overridden per firm (custom pricing).

| Kind | Price | Licence | Updates |
|---|---|---|---|
| Recurring | per seat per month and per year, optional base fee | renews each month or year | every update |
| One-time | once: per seat, a flat price, or both | no end date, or a term (N days, months or years) that can be bought again | every update, or N months with an optional updates-renewal price |
| Free | none | no end date, or a trial term (N days, months or years) | every update |

* **Setup fee:** optional per plan, overridable per firm (0 waives it). It is added once, to the first payment link
  created after the subscription starts, and is not added to another link while an unpaid one (from the last 30
  days) carries it. It can also be paid on its own.
* **Start:** a free plan (or a trial) starts at once, or on a chosen date. A paid plan starts `pending`: the key
  does not activate, and the term starts on the day its first payment is captured through Razorpay. There is no
  offline payment.
* **Changing plan:** between recurring plans the change is prorated. To or from a one-time or free plan, the new
  plan starts on the payment date (free: at once, without payment) and no credit is given automatically for the
  unused part of the old plan; the order screen says so.
* **Offline licence file:** for a server that cannot reach the licence server, staff issue a signed `.ipl` file
  for the installation id shown on the firm's Licence screen. It binds the key to that installation like an
  activation.

Rate limiting is an **in-memory token bucket per client IP**, so it is only correct on a **single instance**.
Behind a reverse proxy, set `TRUST_PROXY=true`. With more than one instance, move rate limiting to the proxy
or a shared store.

## Admin lists: filters and sorting

Every admin list has a filter form above it. The forms are plain GET forms, so a filtered list is an
ordinary address that can be bookmarked or sent to another operator. The line under each form says how many
rows are shown out of the whole list; *Clear filters* resets the form. On a firm's page each table has its own
form (parameters prefixed `k`, `p`, `i` and `n`); applying one keeps the others and the seat or plan quote,
and the page returns to that table. A table's form appears once it has more than one row. On an invoice's page the
filters only change what is shown: each line keeps its number, a *Lines shown* row adds up the visible lines in
integer paise under the invoice total, and printing always gives the whole invoice in its own order.

| List | Filters | Sort |
|---|---|---|
| Firms | search (name, email, phone, GSTIN); status; plan or no subscription; state; renewal (paid-until date has passed, renews in the next 30 days, paid for longer, no subscription) | name, paid until, seats, created |
| Payments | search (firm, Razorpay order or payment id, failure code, invoice number); status; purpose; invoice issued or not; created from/to | created, amount, firm |
| Webhook events (on Payments) | search (event id, start of the payload sha256); type; outcome | received |
| Invoices | search (number, customer, customer GSTIN); financial year; issue date from/to; CGST + SGST or IGST | number, total, customer |
| Plans | search (code, name); active or inactive | code, name, seat price, subscriptions |
| Releases | search (version, notes); channel; status (live, superseded, rolled back) | released |
| Audit log | search (action, target, admin email); admin or system; action; from/to | time |
| Dashboard: needs attention | search (firm, text); urgent, check or upcoming; reason (term ended, suspended, payment overdue, renewal due, installation not seen; each with its count) | most urgent, earliest date (term end or last seen), firm |
| Dashboard: notifications to all firms | search (title, message); severity; still showing or expired | created, most severe first |
| Invoice page: line items | search (description, SAC); charges or credits; SAC (when the invoice has more than one) | as on the invoice, total, description |
| Pay page (public checkout): this order's timeline | show everything, payment steps, failed attempts or the tax invoice (shown when the order has more than one event); a step from before `authorizedAt`/`failedAt` were recorded shows "time not recorded" | oldest, newest |
| Pay page (public checkout): receipts (the firm's tax invoices) | invoice number; purpose; issue date from/to (shown when the firm has more than one invoice; up to 50 rows) | newest, oldest, largest or smallest total |
| Pay page (public checkout): receipt lines (lines of the latest 50 tax invoices) | find a line (descriptions only); invoice; charges or credits (shown when there is more than one line); a filtered list shows the total of the lines shown | newest or oldest invoice first, largest or smallest total, description |
| Pay page (public checkout): payments by this firm | invoice number; status; purpose (shown when the firm has more than one payment; up to 50 rows) | newest, oldest, amount |
| Pay page (public checkout): order lines | find a line; charges or credits (shown when the order has more than one line); the tax rows and *Total payable* always cover the whole order | as on the invoice, total, description |
| Firm page: quote previews (renewal, change seats, change plan) | the same line filters, one set per preview (parameters prefixed `r`, `s` and `c`); the quote being previewed is kept | as on the invoice, total, description |
| Firm page: licence keys | search (licence id, last 4, installation id, app version); active or revoked; bound, not bound, or bound but not seen for 30 days | created, last seen |
| Firm page: payments | as Payments, for this firm | created, amount |
| Firm page: invoices | as Invoices, for this firm | number, total |
| Firm page: notifications | search (title, message); severity; still showing or expired | created, most severe first |

Dates are IST calendar days. Only listed values are accepted (`src/lib/list-filters.ts`); anything else in the
address falls back to the default. Lists still load at most 200 firms or payments, 300 invoices, 100 releases,
50 webhook events, 500 audit records, 50 notifications on the dashboard and 50 rows per table on a firm's page; when a list reaches its limit the line under the form says so.

## Security

* Admin sessions use a random 256-bit token in a `__Host-om_admin` cookie (`HttpOnly`, `Secure`,
  `SameSite=Strict`, 8 h). Only its sha256 is stored. TOTP is RFC 6238 with ±1 step and replay protection.
  TOTP secrets are encrypted with AES-256-GCM (`TOTP_ENCRYPTION_KEY`).
* CSRF protection has three layers: SameSite=Strict cookies, a same-origin check in `src/middleware.ts` on
  every non-GET request outside `/api/v1` and `/api/webhooks` (`Origin` must equal `APP_ORIGIN`), and Next's
  built-in Server Action origin check.
* Headers: a CSP with a per-request nonce (middleware); `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy: no-referrer`, HSTS and `Permissions-Policy` (`next.config.ts`). Razorpay script and
  frame sources are allowed on `/pay/*` only.
* Every admin mutation is checked against the role server-side and written to `AdminAuditLog`.

## Scripts

| Command | |
|---|---|
| `pnpm --filter @invoice-parser/superadmin test` | vitest unit tests; `tests/db` runs only with `TEST_DATABASE_URL` |
| `pnpm --filter @invoice-parser/superadmin typecheck` | `prisma generate && tsc --noEmit` |
| `pnpm --filter @invoice-parser/superadmin build` | `prisma generate && next build` |
| `pnpm --filter @invoice-parser/superadmin lint` | ESLint |
| `node scripts/gen-signing-key.mjs <key_id>` | new Ed25519 signing keypair (private key on stdout) |
| `node scripts/gen-test-vectors.mjs` | regenerates `test-vectors/license.json` |
| `node scripts/create-admin.mjs <email> <role>` | first admin user |

## Cross-language test vectors

`test-vectors/license.json` holds a **TEST ONLY** Ed25519 keypair, derived from a public label, so it is not
secret and must never be used in production. It also holds sample `IPL1` and `IPM1` payloads, the exact
envelopes, and tokens that must fail verification. `tests/envelope.test.ts` checks that the TypeScript
signer reproduces these vectors byte for byte, and `tests/unit/test_licensing.py` checks that the Python licence
agent accepts them and rejects the invalid ones.

## Known limitations

* Renewing early extends the paid term (`currentPeriodEnd`). Proration for a later seat increase covers only
  the current one-interval billing period, not the prepaid extra period.
* A plan change with a net credit is not applied automatically. The UI shows the credit, and staff record it
  manually. Changes to or from one-time and free plans give no credit at all.
* No customer self-service portal: checkout links are created by staff.
* Tested against PostgreSQL in CI: the migrations and the webhook path (capture, idempotency, concurrent
  deliveries, invoice numbering). The licence endpoints and the plan kinds also run against PostgreSQL in `tests/db`. The admin
  pages, TOTP sign-in and checkout page have not yet run against a Razorpay test account.
