import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { can } from "@/lib/auth/roles";
import { openSecret, sealSecret } from "@/lib/auth/secretbox";
import { base32Decode, base32Encode, hotp, totp, totpStep, verifyTotp } from "@/lib/auth/totp";
import { parseRupeesToPaise } from "@/lib/forms";
import { generateLicenseId, generateLicenseKey, hashLicenseKey, LICENSE_KEY_RE, licenseKeyLast4 } from "@/lib/license-key";
import { clientIp, TokenBucketLimiter } from "@/lib/rate-limit";

// RFC 6238 appendix B secret ("12345678901234567890"), 6-digit truncation of the SHA-1 vectors.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));

describe("TOTP", () => {
  it("matches RFC 6238 / 4226 vectors", () => {
    expect(RFC_SECRET).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(hotp(base32Decode(RFC_SECRET), 0)).toBe("755224");
    expect(totp(RFC_SECRET, 59_000)).toBe("287082");
    expect(totp(RFC_SECRET, 1_111_111_109_000)).toBe("081804");
    expect(totp(RFC_SECRET, 20_000_000_000_000)).toBe("353130");
  });

  it("accepts +/-1 step and refuses replays", () => {
    const now = 1_111_111_109_000;
    const code = totp(RFC_SECRET, now);
    expect(verifyTotp(RFC_SECRET, code, now + 30_000, null)).toBe(totpStep(now));
    expect(verifyTotp(RFC_SECRET, code, now + 90_000, null)).toBeNull();
    expect(verifyTotp(RFC_SECRET, code, now, totpStep(now))).toBeNull();
    expect(verifyTotp(RFC_SECRET, "12345", now, null)).toBeNull();
  });
});

describe("secretbox", () => {
  it("round-trips and detects tampering or the wrong key", () => {
    const key = randomBytes(32).toString("base64");
    const sealed = sealSecret("JBSWY3DPEHPK3PXP", key);
    expect(openSecret(sealed, key)).toBe("JBSWY3DPEHPK3PXP");
    expect(() => openSecret(sealed, randomBytes(32).toString("base64"))).toThrow();
    const parts = sealed.split(".");
    parts[3] = Buffer.from("AAAAAAAAAAAAAAAA").toString("base64url");
    expect(() => openSecret(parts.join("."), key)).toThrow();
  });
});

describe("licence keys", () => {
  it("generates well-formed keys and stable hashes", () => {
    const k = generateLicenseKey();
    expect(k).toMatch(LICENSE_KEY_RE);
    expect(k).not.toMatch(/[01ILOU]/);
    expect(hashLicenseKey(k)).toBe(hashLicenseKey(` ${k.toLowerCase()} `));
    expect(hashLicenseKey(k)).toMatch(/^[0-9a-f]{64}$/);
    expect(licenseKeyLast4("abcd-efgh-jkmn-pqrs")).toBe("PQRS");
    expect(generateLicenseId()).toMatch(/^lic_[a-z2-7]{24}$/);
    expect(new Set(Array.from({ length: 200 }, generateLicenseKey)).size).toBe(200);
  });
});

describe("roles", () => {
  it("restricts by role", () => {
    expect(can("superadmin", "releases:write")).toBe(true);
    expect(can("support", "releases:write")).toBe(false);
    expect(can("finance", "billing:write")).toBe(true);
    expect(can("support", "billing:write")).toBe(false);
    expect(can("support", "licenses:write")).toBe(true);
  });
});

describe("rupee parsing", () => {
  it("parses to integer paise without floats", () => {
    expect(parseRupeesToPaise("999")).toBe(99_900);
    expect(parseRupeesToPaise("999.5")).toBe(99_950);
    expect(parseRupeesToPaise("1,23,456.78")).toBe(12_345_678);
    expect(parseRupeesToPaise("0.07")).toBe(7);
    expect(() => parseRupeesToPaise("9.999")).toThrow();
    expect(() => parseRupeesToPaise("-5")).toThrow();
    expect(() => parseRupeesToPaise("1e3")).toThrow();
  });
});

describe("rate limiting", () => {
  it("allows a burst then throttles until refill", () => {
    const l = new TokenBucketLimiter({ capacity: 2, refillPerSecond: 1 });
    expect(l.take("ip", 0)).toBe(0);
    expect(l.take("ip", 0)).toBe(0);
    expect(l.take("ip", 0)).toBeGreaterThan(0);
    expect(l.take("other", 0)).toBe(0);
    expect(l.take("ip", 1_000)).toBe(0);
  });

  it("only trusts proxy headers when configured, using the proxy-appended entry", () => {
    const h = new Headers({ "x-forwarded-for": "6.6.6.6, 10.0.0.1" });
    expect(clientIp(h, false)).toBe("direct");
    expect(clientIp(h, true)).toBe("10.0.0.1");
    expect(clientIp(new Headers({ "x-real-ip": "1.2.3.4" }), true)).toBe("1.2.3.4");
  });
});
