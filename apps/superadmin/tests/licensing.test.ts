import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { publicKeyFromRaw, rawPublicKey, verifyEnvelope } from "@/lib/envelope";
import { hashLicenseKey } from "@/lib/license-key";
import { MemoryLicensingRepo } from "@/lib/licensing/memory-repo";
import { activateLicense, issueOfflineLicense, refreshLicense, type LicenseRecord, type LicensingDeps } from "@/lib/licensing/service";

const KEY = "ABCD-EFGH-JKMN-PQRS";
const { privateKey } = generateKeyPairSync("ed25519");
const keyring = new Map([["k1", publicKeyFromRaw(rawPublicKey(privateKey))]]);
const NOW = new Date("2026-05-10T06:15:30.123Z");

function setup(overrides: Partial<Omit<LicenseRecord, "boundInstallationId">> = {}) {
  const repo = new MemoryLicensingRepo();
  repo.addLicense({
    id: "lic_one",
    keyHash: hashLicenseKey(KEY),
    status: "active",
    firm: { id: "firm_1", name: "Mehta & Co", status: "active", graceDaysOverride: null },
    subscription: { status: "active", seats: 5, planCode: "pro", planGraceDays: 10, periodStart: "2026-04-01", periodEnd: "2027-04-01", updatesUntil: null },
    ...overrides,
  });
  const deps: LicensingDeps = { repo, signingKey: { keyId: "k1", privateKey }, now: () => NOW, defaultGraceDays: 15 };
  return { repo, deps };
}

function decode(token: string) {
  return verifyEnvelope(token, "IPL1", keyring).payload;
}

describe("activate", () => {
  it("binds the installation and issues a signed licence", async () => {
    const { repo, deps } = setup();
    const r = await activateLicense({ license_key: KEY.toLowerCase(), installation_id: "inst_A", app_version: "0.1.0" }, deps);
    expect(r.status).toBe(200);
    if (r.status !== 200) throw new Error("expected 200");
    expect(r.body.server_time).toBe("2026-05-10T06:15:30Z");
    expect(decode(r.body.token)).toEqual({
      format: 1,
      key_id: "k1",
      license_id: "lic_one",
      firm_id: "firm_1",
      firm_name: "Mehta & Co",
      plan: "pro",
      seats: 5,
      installation_id: "inst_A",
      issued_at: "2026-05-10T06:15:30Z",
      valid_from: "2026-03-31T18:30:00Z",
      valid_until: "2027-03-31T18:30:00Z",
      grace_days: 10,
      status: "active",
      updates_until: null,
    });
    expect(repo.installations.get("inst_A")).toMatchObject({ licenseId: "lic_one", appVersion: "0.1.0" });
    expect(repo.issued).toHaveLength(1);
    expect(repo.issued[0]).toMatchObject({ reason: "activate", status: "active", seats: 5, keyId: "k1" });
  });

  it("is idempotent for the same installation and 409s for another", async () => {
    const { deps } = setup();
    await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.1.0" }, deps);
    expect((await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.1.1" }, deps)).status).toBe(200);
    const other = await activateLicense({ license_key: KEY, installation_id: "inst_B", app_version: "0.1.0" }, deps);
    expect(other.status).toBe(409);
  });

  it("404s unknown and revoked keys", async () => {
    const { deps } = setup();
    expect((await activateLicense({ license_key: "ZZZZ-ZZZZ-ZZZZ-ZZZZ", installation_id: "inst_A", app_version: "0.1.0" }, deps)).status).toBe(404);
    const revoked = setup({ status: "revoked" });
    expect((await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.1.0" }, revoked.deps)).status).toBe(404);
  });

  it("403s a licence without a subscription", async () => {
    const { deps } = setup({ subscription: null });
    expect((await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.1.0" }, deps)).status).toBe(403);
  });
});

describe("refresh", () => {
  async function activated(overrides: Partial<Omit<LicenseRecord, "boundInstallationId">> = {}) {
    const s = setup(overrides);
    await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.1.0" }, s.deps);
    return s;
  }

  it("records version and peak seats, and reissues the licence", async () => {
    const { repo, deps } = await activated();
    const r = await refreshLicense({ license_id: "lic_one", installation_id: "inst_A", app_version: "0.2.0", seats_in_use: 7 }, deps);
    expect(r.status).toBe(200);
    await refreshLicense({ license_id: "lic_one", installation_id: "inst_A", app_version: "0.2.0", seats_in_use: 3 }, deps);
    expect(repo.installations.get("inst_A")).toMatchObject({ appVersion: "0.2.0", seatsInUsePeak: 3, seatsInUseMax: 7 });
    if (r.status !== 200) throw new Error("expected 200");
    expect(decode(r.body.token)).toMatchObject({ status: "active", seats: 5 });
    expect(repo.issued.map((t) => t.reason)).toEqual(["activate", "refresh", "refresh"]);
  });

  it("refuses an installation the licence is not bound to", async () => {
    const { deps } = await activated();
    expect((await refreshLicense({ license_id: "lic_one", installation_id: "inst_B", app_version: "0.1.0", seats_in_use: 1 }, deps)).status).toBe(409);
    expect((await refreshLicense({ license_id: "lic_nope", installation_id: "inst_A", app_version: "0.1.0", seats_in_use: 1 }, deps)).status).toBe(404);
  });

  it("reflects renewals: new period end and seats", async () => {
    const s = await activated();
    const rec = s.repo.licenses.get("lic_one")!;
    rec.subscription = { ...rec.subscription!, seats: 8, periodEnd: "2028-04-01" };
    const r = await refreshLicense({ license_id: "lic_one", installation_id: "inst_A", app_version: "0.1.0", seats_in_use: 2 }, s.deps);
    if (r.status !== 200) throw new Error("expected 200");
    expect(decode(r.body.token)).toMatchObject({ seats: 8, valid_until: "2028-03-31T18:30:00Z" });
  });

  it.each([
    ["revoked key", (r: Omit<LicenseRecord, "boundInstallationId">) => (r.status = "revoked")],
    ["suspended firm", (r: Omit<LicenseRecord, "boundInstallationId">) => (r.firm.status = "suspended")],
    ["suspended subscription", (r: Omit<LicenseRecord, "boundInstallationId">) => (r.subscription!.status = "suspended")],
    ["cancelled subscription", (r: Omit<LicenseRecord, "boundInstallationId">) => (r.subscription!.status = "cancelled")],
  ])("issues a suspended licence for a %s", async (_name, mutate) => {
    const s = await activated();
    mutate(s.repo.licenses.get("lic_one")!);
    const r = await refreshLicense({ license_id: "lic_one", installation_id: "inst_A", app_version: "0.1.0", seats_in_use: 1 }, s.deps);
    if (r.status !== 200) throw new Error("expected 200");
    expect(decode(r.body.token).status).toBe("suspended");
  });

  it("keeps past_due subscriptions active (the app shows grace via valid_until)", async () => {
    const s = await activated();
    s.repo.licenses.get("lic_one")!.subscription!.status = "past_due";
    const r = await refreshLicense({ license_id: "lic_one", installation_id: "inst_A", app_version: "0.1.0", seats_in_use: 1 }, s.deps);
    if (r.status !== 200) throw new Error("expected 200");
    expect(decode(r.body.token).status).toBe("active");
  });

  it("uses the firm's grace override, then the plan's, then the default 15", async () => {
    const withOverride = await activated({ firm: { id: "firm_1", name: "X", status: "active", graceDaysOverride: 30 } });
    let r = await refreshLicense({ license_id: "lic_one", installation_id: "inst_A", app_version: "0.1.0", seats_in_use: 1 }, withOverride.deps);
    if (r.status !== 200) throw new Error("expected 200");
    expect(decode(r.body.token).grace_days).toBe(30);
    const withDefault = await activated({
      subscription: { status: "active", seats: 1, planCode: "basic", planGraceDays: null, periodStart: "2026-04-01", periodEnd: "2026-05-01", updatesUntil: null },
    });
    r = await refreshLicense({ license_id: "lic_one", installation_id: "inst_A", app_version: "0.1.0", seats_in_use: 1 }, withDefault.deps);
    if (r.status !== 200) throw new Error("expected 200");
    expect(decode(r.body.token).grace_days).toBe(15);
  });
});

describe("plan kinds in the licence", () => {
  const sub = { status: "active" as const, seats: 2, planCode: "once", planGraceDays: 15, periodStart: "2026-04-01", periodEnd: null, updatesUntil: "2027-04-01" };

  it("issues a licence without an end date and with an updates end, to agents that can read it", async () => {
    const { deps } = setup({ subscription: sub });
    const old = await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.1.0" }, deps);
    expect(old).toMatchObject({ status: 426, body: { error: "agent_too_old" } });
    const r = await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.2.0" }, deps);
    if (r.status !== 200) throw new Error("expected 200");
    expect(decode(r.body.token)).toMatchObject({ valid_until: null, updates_until: "2027-03-31T18:30:00Z", plan: "once" });
  });

  it("does not activate a subscription that waits for its first payment", async () => {
    const { deps } = setup({ subscription: { ...sub, status: "pending" } });
    const r = await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.2.0" }, deps);
    expect(r).toMatchObject({ status: 403, body: { error: "awaiting_payment" } });
  });

  it("refuses a refresh from below the minimum supported version, unless the firm's updates ended before that release", async () => {
    const { repo, deps } = setup({ subscription: { ...sub, periodEnd: "2027-04-01", updatesUntil: null } });
    await activateLicense({ license_key: KEY, installation_id: "inst_A", app_version: "0.2.0" }, deps);
    repo.stableRelease = { version: "0.4.0", minSupportedVersion: "0.3.0", releasedAt: new Date("2026-05-01T00:00:00Z") };
    const refresh = () => refreshLicense({ license_id: "lic_one", installation_id: "inst_A", app_version: "0.2.0", seats_in_use: 1 }, deps);
    expect(await refresh()).toMatchObject({ status: 426, body: { error: "update_required", min_supported_version: "0.3.0" } });
    // Updates included only until 01-04-2026: the 0.4.0 release (01-05-2026) is not theirs, so they are not held to it.
    repo.licenses.get("lic_one")!.subscription = { ...sub, periodEnd: "2027-04-01", updatesUntil: "2026-04-01" };
    expect((await refresh()).status).toBe(200);
  });

  it("issues an offline licence file bound to the installation, and refuses another installation", async () => {
    const { repo, deps } = setup({ subscription: { ...sub, updatesUntil: null } });
    const r = await issueOfflineLicense("lic_one", "inst_OFF", deps);
    if (!r.ok) throw new Error(r.message);
    expect(decode(r.token)).toMatchObject({ installation_id: "inst_OFF", valid_until: null });
    expect(repo.issued.at(-1)).toMatchObject({ reason: "offline", installationId: "inst_OFF", validUntil: null });
    expect(await issueOfflineLicense("lic_one", "inst_OTHER", deps)).toMatchObject({ ok: false });
  });
});
