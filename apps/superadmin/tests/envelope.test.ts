import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  b64urlDecode,
  canonicalJson,
  privateKeyFromBase64,
  privateKeyFromSeed,
  publicKeyFromRaw,
  rawPublicKey,
  rawSeed,
  signEnvelope,
  verifyEnvelope,
} from "@/lib/envelope";

const vectors = JSON.parse(readFileSync(new URL("../test-vectors/license.json", import.meta.url), "utf8"));
const testSeed = Buffer.from(vectors.test_keypair.private_seed_b64, "base64");
const testKey = privateKeyFromSeed(testSeed);
const keyring = new Map([[vectors.test_keypair.key_id as string, publicKeyFromRaw(Buffer.from(vectors.test_keypair.public_key_raw_b64, "base64"))]]);

describe("canonical JSON", () => {
  it("sorts keys recursively without whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: null, y: "x" }], c: true } })).toBe('{"a":{"c":true,"d":[3,{"y":"x","z":null}]},"b":1}');
  });
  it("refuses non-integer numbers", () => {
    expect(() => canonicalJson({ a: 1.5 })).toThrow();
  });
});

describe("envelope signing", () => {
  it("round-trips with a fresh key", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const ring = new Map([["k1", publicKeyFromRaw(rawPublicKey(privateKey))]]);
    const token = signEnvelope("IPL1", { key_id: "k1", seats: 3, firm_name: "Ā & Co" }, privateKey);
    expect(token.startsWith("IPL1.")).toBe(true);
    expect(token).not.toContain("=");
    const { keyId, payload } = verifyEnvelope(token, "IPL1", ring);
    expect(keyId).toBe("k1");
    expect(payload).toEqual({ firm_name: "Ā & Co", key_id: "k1", seats: 3 });
  });

  it("reproduces the committed cross-language test vectors byte for byte", () => {
    expect(rawPublicKey(testKey).toString("base64")).toBe(vectors.test_keypair.public_key_raw_b64);
    expect(signEnvelope("IPL1", vectors.license.payload, testKey)).toBe(vectors.license.token);
    expect(signEnvelope("IPM1", vectors.manifest.payload, testKey)).toBe(vectors.manifest.token);
    const body = (vectors.license.token as string).split(".")[1]!;
    expect(b64urlDecode(body).toString("utf8")).toBe(vectors.license.payload_json);
    expect(verifyEnvelope(vectors.license.token, "IPL1", keyring).payload).toEqual(vectors.license.payload);
    expect(verifyEnvelope(vectors.manifest.token, "IPM1", keyring).payload).toEqual(vectors.manifest.payload);
  });

  it("rejects every invalid vector", () => {
    for (const v of vectors.invalid_tokens as { reason: string; token: string }[]) {
      expect(() => verifyEnvelope(v.token, "IPL1", keyring), v.reason).toThrow();
    }
  });

  it("rejects unknown keys, wrong prefixes and key_id mismatches", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    expect(() => verifyEnvelope(signEnvelope("IPL1", { key_id: "test-2026" }, privateKey), "IPL1", keyring)).toThrow(/signature/);
    expect(() => verifyEnvelope(vectors.license.token, "IPM1", keyring)).toThrow(/prefix/);
    const wrongId = signEnvelope("IPL1", { key_id: "other" }, testKey);
    expect(() => verifyEnvelope(wrongId, "IPL1", keyring)).toThrow(/key_id/);
    expect(() => verifyEnvelope("IPL1.abc", "IPL1", keyring)).toThrow(/malformed/);
  });

  it("loads private keys from a raw seed or PKCS#8 DER (base64)", () => {
    const fromSeed = privateKeyFromBase64(testSeed.toString("base64"));
    const der = testKey.export({ format: "der", type: "pkcs8" });
    const fromDer = privateKeyFromBase64(der.toString("base64"));
    expect(rawSeed(fromSeed).equals(testSeed)).toBe(true);
    expect(rawSeed(fromDer).equals(testSeed)).toBe(true);
    expect(() => privateKeyFromBase64(Buffer.alloc(31).toString("base64"))).toThrow();
  });
});
