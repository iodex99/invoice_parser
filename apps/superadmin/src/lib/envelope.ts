/**
 * Signed envelope shared by licences (IPL1) and release manifests (IPM1), per docs/LICENSING_PROTOCOL.md:
 *
 *   <prefix>.<base64url(UTF-8 JSON payload)>.<base64url(Ed25519 signature over ASCII "<prefix>.<payload>")>
 *
 * base64url is always unpadded. Payload JSON is emitted with sorted keys and no whitespace.
 */
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

export type EnvelopePrefix = "IPL1" | "IPM1";

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

export function b64urlEncode(data: Uint8Array): string {
  return Buffer.from(data).toString("base64url");
}

/** Strict decoder: rejects padding and characters outside the URL-safe alphabet. */
export function b64urlDecode(text: string): Buffer {
  if (!B64URL_RE.test(text) || text.length % 4 === 1) throw new Error("invalid base64url");
  return Buffer.from(text, "base64url");
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** JSON with object keys sorted (by UTF-16 code unit, i.e. ASCII order for our keys) and no whitespace. */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("only safe integers are allowed in signed payloads");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k] as JsonValue)}`)
    .join(",")}}`;
}

export function signEnvelope(prefix: EnvelopePrefix, payload: { [key: string]: JsonValue }, privateKey: KeyObject): string {
  if (privateKey.asymmetricKeyType !== "ed25519" || privateKey.type !== "private") {
    throw new Error("signing key must be an Ed25519 private key");
  }
  const body = b64urlEncode(Buffer.from(canonicalJson(payload), "utf8"));
  const signingInput = `${prefix}.${body}`;
  const signature = sign(null, Buffer.from(signingInput, "ascii"), privateKey);
  return `${signingInput}.${b64urlEncode(signature)}`;
}

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeError";
  }
}

/**
 * Verifies an envelope against a keyring and returns the parsed payload. The signature is checked
 * over the received bytes before the JSON is parsed; the payload's key_id must name the key that
 * verified it.
 */
export function verifyEnvelope(
  token: string,
  expectedPrefix: EnvelopePrefix,
  keyring: ReadonlyMap<string, KeyObject>,
): { keyId: string; payload: Record<string, unknown> } {
  const parts = token.split(".");
  if (parts.length !== 3) throw new EnvelopeError("malformed envelope");
  const [prefix, body, sig] = parts as [string, string, string];
  if (prefix !== expectedPrefix) throw new EnvelopeError("wrong envelope prefix");
  let signature: Buffer;
  try {
    b64urlDecode(body);
    signature = b64urlDecode(sig);
  } catch {
    throw new EnvelopeError("malformed base64url");
  }
  if (signature.length !== 64) throw new EnvelopeError("bad signature length");
  const signingInput = Buffer.from(`${prefix}.${body}`, "ascii");
  let verifiedBy: string | null = null;
  for (const [keyId, key] of keyring) {
    if (verify(null, signingInput, key, signature)) {
      verifiedBy = keyId;
      break;
    }
  }
  if (verifiedBy === null) throw new EnvelopeError("bad signature");
  let payload: unknown;
  try {
    payload = JSON.parse(b64urlDecode(body).toString("utf8"));
  } catch {
    throw new EnvelopeError("payload is not JSON");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new EnvelopeError("payload is not an object");
  const p = payload as Record<string, unknown>;
  if (p.key_id !== verifiedBy) throw new EnvelopeError("key_id does not match the verifying key");
  return { keyId: verifiedBy, payload: p };
}

// ---- Ed25519 key helpers -------------------------------------------------------------------

// DER prefixes for Ed25519 PKCS#8 private keys and SPKI public keys (RFC 8410).
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Builds a private key from a raw 32-byte Ed25519 seed. */
export function privateKeyFromSeed(seed: Uint8Array): KeyObject {
  if (seed.length !== 32) throw new Error("Ed25519 seed must be 32 bytes");
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed)]), format: "der", type: "pkcs8" });
}

/**
 * Parses a base64 private key: either a raw 32-byte seed (preferred) or a 48-byte PKCS#8 DER
 * encoding of an Ed25519 key.
 */
export function privateKeyFromBase64(text: string): KeyObject {
  const raw = Buffer.from(text.trim(), "base64");
  if (raw.length === 32) return privateKeyFromSeed(raw);
  if (raw.length === 48 && raw.subarray(0, 16).equals(PKCS8_ED25519_PREFIX)) {
    return createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
  }
  throw new Error("signing key must be base64 of a 32-byte Ed25519 seed or a 48-byte PKCS#8 DER key");
}

export function publicKeyFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new Error("Ed25519 public key must be 32 bytes");
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(raw)]), format: "der", type: "spki" });
}

/** Raw 32-byte public key for a private or public Ed25519 KeyObject. */
export function rawPublicKey(key: KeyObject): Buffer {
  const pub = key.type === "private" ? createPublicKey(key) : key;
  const der = pub.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32);
}

/** Raw 32-byte seed of an Ed25519 private key. */
export function rawSeed(key: KeyObject): Buffer {
  const der = key.export({ format: "der", type: "pkcs8" });
  return der.subarray(der.length - 32);
}
