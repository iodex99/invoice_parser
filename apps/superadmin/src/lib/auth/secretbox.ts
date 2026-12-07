/** AES-256-GCM encryption for small secrets at rest (TOTP seeds). Key: TOTP_ENCRYPTION_KEY (base64, 32 bytes). */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function key(keyBase64: string | undefined = process.env.TOTP_ENCRYPTION_KEY): Buffer {
  const k = Buffer.from(keyBase64 ?? "", "base64");
  if (k.length !== 32) throw new Error("TOTP_ENCRYPTION_KEY must be base64 of 32 random bytes");
  return k;
}

/** Returns "v1.<iv>.<tag>.<ciphertext>" (base64url parts). */
export function sealSecret(plaintext: string, keyBase64?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(keyBase64), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function openSecret(sealed: string, keyBase64?: string): string {
  const [v, iv, tag, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("malformed sealed secret");
  const decipher = createDecipheriv("aes-256-gcm", key(keyBase64), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}
