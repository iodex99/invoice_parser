/**
 * Human licence keys: XXXX-XXXX-XXXX-XXXX from a 30-symbol alphabet without look-alikes
 * (no 0/O, 1/I/L, U), about 78 bits of entropy. Only sha256(normalised key) and the last 4
 * characters are stored; the plaintext is shown to the admin once.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";

export const LICENSE_KEY_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
export const LICENSE_KEY_RE = /^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/;

export function generateLicenseKey(): string {
  const groups: string[] = [];
  for (let g = 0; g < 4; g++) {
    let s = "";
    for (let i = 0; i < 4; i++) s += LICENSE_KEY_ALPHABET.charAt(randomInt(LICENSE_KEY_ALPHABET.length));
    groups.push(s);
  }
  return groups.join("-");
}

export function normalizeLicenseKey(key: string): string {
  return key.trim().toUpperCase();
}

/** sha256 hex of the normalised key. */
export function hashLicenseKey(key: string): string {
  return createHash("sha256").update(normalizeLicenseKey(key), "utf8").digest("hex");
}

export function licenseKeyLast4(key: string): string {
  return normalizeLicenseKey(key).slice(-4);
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Stable licence id, e.g. "lic_k3j5..." (24 random base32 characters, 120 bits). */
export function generateLicenseId(): string {
  const bytes = randomBytes(24);
  let s = "";
  for (const b of bytes) s += ID_ALPHABET.charAt(b & 31);
  return `lic_${s}`;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
