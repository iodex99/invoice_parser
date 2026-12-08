import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { publicKeyFromRaw, rawPublicKey, verifyEnvelope } from "@/lib/envelope";
import { artifactHostAllowed, buildManifestPayload, releaseStatuses, signManifest, type ReleaseRecord } from "@/lib/releases/manifest";
import { compareSemver } from "@/lib/releases/semver";

const art = [{ name: "Setup.exe", url: "https://releases.offmanual.example/Setup.exe", sha256: "a".repeat(64), size: 1000 }];
function rel(version: string, rolledBack = false, channel: "stable" | "beta" = "stable"): ReleaseRecord {
  return { version, channel, releasedAt: new Date("2026-05-01T00:00:00.500Z"), minSupportedVersion: "0.1.0", artifacts: art, notes: `v${version}`, rolledBack };
}

describe("semver", () => {
  it("orders by precedence", () => {
    const sorted = ["0.10.0", "0.2.0", "1.0.0-beta.2", "1.0.0", "1.0.0-alpha", "1.0.0-beta.11", "0.2.0+build5"].sort(compareSemver);
    expect(sorted).toEqual(["0.2.0", "0.2.0+build5", "0.10.0", "1.0.0-alpha", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0"]);
  });
});

describe("release manifest", () => {
  it("describes the newest release on the channel", () => {
    const p = buildManifestPayload([rel("0.1.0"), rel("0.3.0"), rel("0.2.0"), rel("0.9.0", false, "beta")], "stable", "k1");
    expect(p).toMatchObject({ format: 1, key_id: "k1", channel: "stable", version: "0.3.0", rollback_to: null, released_at: "2026-05-01T00:00:00Z" });
  });

  it("falls back and sets rollback_to when the newest was rolled back", () => {
    const p = buildManifestPayload([rel("0.1.0"), rel("0.3.0", true), rel("0.2.0")], "stable", "k1");
    expect(p).toMatchObject({ version: "0.2.0", rollback_to: "0.2.0", notes: "v0.2.0" });
  });

  it("returns null when there is nothing to offer", () => {
    expect(buildManifestPayload([], "stable", "k1")).toBeNull();
    expect(buildManifestPayload([rel("0.1.0", true)], "stable", "k1")).toBeNull();
    expect(buildManifestPayload([rel("0.1.0")], "beta", "k1")).toBeNull();
  });

  it("is signed as IPM1 and verifies", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const payload = buildManifestPayload([rel("0.2.0")], "stable", "k1")!;
    const token = signManifest(payload, privateKey);
    const { payload: back } = verifyEnvelope(token, "IPM1", new Map([["k1", publicKeyFromRaw(rawPublicKey(privateKey))]]));
    expect(back).toEqual(payload);
  });

  it("allows only HTTPS artifact URLs on allow-listed hosts", () => {
    const hosts = ["releases.offmanual.example"];
    expect(artifactHostAllowed("https://releases.offmanual.example/a.exe", hosts)).toBe(true);
    expect(artifactHostAllowed("http://releases.offmanual.example/a.exe", hosts)).toBe(false);
    expect(artifactHostAllowed("https://evil.example/a.exe", hosts)).toBe(false);
    expect(artifactHostAllowed("https://releases.offmanual.example.evil.example/a.exe", hosts)).toBe(false);
    expect(artifactHostAllowed("not a url", hosts)).toBe(false);
  });
});

describe("release statuses for the admin list", () => {
  it("labels only the release the manifest serves on each channel as live", () => {
    const rs = [rel("0.2.4"), rel("0.3.0"), rel("0.3.1", true), rel("0.3.2"), rel("0.4.0-beta.1", false, "beta"), rel("0.3.9", true, "beta")];
    const st = releaseStatuses(rs);
    expect(rs.map((r) => `${r.channel}:${r.version}=${st.get(r)}`)).toEqual([
      "stable:0.2.4=superseded",
      "stable:0.3.0=superseded",
      "stable:0.3.1=rolled_back",
      "stable:0.3.2=live",
      "beta:0.4.0-beta.1=live",
      "beta:0.3.9=rolled_back",
    ]);
    for (const ch of ["stable", "beta"] as const) {
      const live = rs.find((r) => r.channel === ch && st.get(r) === "live");
      expect(buildManifestPayload(rs, ch, "k1")?.version).toBe(live?.version);
    }
  });
});
