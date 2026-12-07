#!/usr/bin/env node
// Generates a new Ed25519 keypair for signing licences (IPL1) and release manifests (IPM1).
//
//   node scripts/gen-signing-key.mjs <key_id>
//
// The PRIVATE key is printed to stdout only. Put it straight into the secret store
// (environment / KMS) as LICENSE_SIGNING_KEY_<KEY_ID>. Never commit it, paste it into chat or
// tickets, or store it in the desktop app. The PUBLIC key goes into the app's keyring.
import { generateKeyPairSync } from "node:crypto";

const keyId = process.argv[2] ?? `k${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyId)) {
  console.error("key_id must match [A-Za-z0-9_-]{1,32}");
  process.exit(1);
}
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const spki = publicKey.export({ format: "der", type: "spki" });
const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
const publicRaw = spki.subarray(spki.length - 32).toString("base64");
const seed = pkcs8.subarray(pkcs8.length - 32).toString("base64");
const envName = `LICENSE_SIGNING_KEY_${keyId.toUpperCase().replace(/-/g, "_")}`;

console.error("WARNING: the private key below is a production secret. Store it only in the secret store; do not save this output to a file in the repository.");
console.log(`key_id:                 ${keyId}`);
console.log(`public key (raw, b64):  ${publicRaw}`);
console.log("");
console.log("# Secret store / environment:");
console.log(`LICENSE_SIGNING_KEY_ID=${keyId}`);
console.log(`${envName}=${seed}`);
