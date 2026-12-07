#!/usr/bin/env node
// Regenerates test-vectors/license.json: a DETERMINISTIC, TEST-ONLY Ed25519 keypair and sample
// IPL1 / IPM1 envelopes for cross-language verification (the Python licence agent).
// The key is derived from a public label, so it is NOT secret and must NEVER be used in production.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LABEL = "Invoice Parser by Off Manual / TEST ONLY licence signing key / never use in production / v1";
const seed = createHash("sha256").update(LABEL, "utf8").digest();
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
const publicRaw = spki.subarray(spki.length - 32);
const KEY_ID = "test-2026";

function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}

function envelope(prefix, payload) {
  const body = Buffer.from(canonical(payload), "utf8").toString("base64url");
  const signingInput = `${prefix}.${body}`;
  return `${signingInput}.${sign(null, Buffer.from(signingInput, "ascii"), privateKey).toString("base64url")}`;
}

const licensePayload = {
  format: 1,
  key_id: KEY_ID,
  license_id: "lic_testvector0000000000001",
  firm_id: "firm_test_0001",
  firm_name: "Sharma & Associates (TEST) — ₹",
  plan: "pro",
  seats: 5,
  installation_id: "inst_test_0001",
  issued_at: "2026-04-01T04:30:00Z",
  valid_from: "2026-03-31T18:30:00Z",
  valid_until: "2027-03-31T18:30:00Z",
  grace_days: 15,
  status: "active",
};
const licenseToken = envelope("IPL1", licensePayload);

const suspendedPayload = { ...licensePayload, status: "suspended", issued_at: "2026-06-01T00:00:00Z" };
const suspendedToken = envelope("IPL1", suspendedPayload);

const manifestPayload = {
  format: 1,
  key_id: KEY_ID,
  channel: "stable",
  version: "0.2.0",
  released_at: "2026-05-01T06:00:00Z",
  min_supported_version: "0.1.0",
  artifacts: [
    { name: "InvoiceParserSetup-0.2.0.exe", url: "https://releases.example.invalid/0.2.0/InvoiceParserSetup-0.2.0.exe", sha256: "0".repeat(64), size: 123456789 },
  ],
  notes: "TEST manifest",
  rollback_to: null,
};
const manifestToken = envelope("IPM1", manifestPayload);

// Negative vectors: each must FAIL verification.
const [p, b, s] = licenseToken.split(".");
const tamperedPayload = Buffer.from(canonical({ ...licensePayload, seats: 50 }), "utf8").toString("base64url");
const invalid = [
  { reason: "payload changed after signing", token: `${p}.${tamperedPayload}.${s}` },
  { reason: "wrong prefix (IPM1 for a licence)", token: `IPM1.${b}.${s}` },
  { reason: "signature truncated", token: `${p}.${b}.${s.slice(0, -4)}` },
  { reason: "padded base64", token: `${p}.${b}=.${s}` },
];

const out = {
  WARNING: "TEST ONLY. This keypair is derived from a public label and is NOT secret. Never use it in production or ship it in a release keyring.",
  description: "Cross-language vectors for docs/LICENSING_PROTOCOL.md envelopes. Regenerate with: node apps/superadmin/scripts/gen-test-vectors.mjs",
  algorithm: "Ed25519 (RFC 8032) over the ASCII bytes '<prefix>.<payload>'; payload = base64url(no padding) of UTF-8 JSON with sorted keys and no whitespace",
  test_keypair: {
    key_id: KEY_ID,
    derivation: `seed = sha256(utf8(${JSON.stringify(LABEL)}))`,
    private_seed_b64: seed.toString("base64"),
    public_key_raw_b64: publicRaw.toString("base64"),
  },
  license: {
    payload: licensePayload,
    payload_json: canonical(licensePayload),
    token: licenseToken,
  },
  license_suspended: { payload: suspendedPayload, token: suspendedToken },
  manifest: { payload: manifestPayload, payload_json: canonical(manifestPayload), token: manifestToken },
  invalid_tokens: invalid,
};

const target = join(dirname(fileURLToPath(import.meta.url)), "..", "test-vectors", "license.json");
writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log(`wrote ${target}`);
