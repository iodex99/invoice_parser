/**
 * Licence activation and refresh against a real PostgreSQL database: the licensing service driven with the Prisma
 * repository (row-locked binding, unique installation per licence, conditional peak-seat update). Runs only when
 * TEST_DATABASE_URL points at a database that has the committed migrations applied (CI job "controlplane-db");
 * every table it uses is emptied first. The Ed25519 signing key is generated per test and never stored.
 */
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publicKeyFromRaw, rawPublicKey, verifyEnvelope } from "@/lib/envelope";
import { generateLicenseId, hashLicenseKey, licenseKeyLast4, sha256Hex } from "@/lib/license-key";
import { PrismaLicensingRepo } from "@/lib/licensing/prisma-repo";
import { activateLicense, refreshLicense, type LicensingDeps, type LicensingResult } from "@/lib/licensing/service";

const url = process.env.TEST_DATABASE_URL;
const KEY = "ABCD-EFGH-JKMN-PQRS";
const KEY_ID = "ktest";
const NOW = new Date("2026-11-20T06:00:00Z"); // 20-11-2026 11:30 IST

type SeedOptions = {
  firmStatus?: "active" | "suspended" | "closed";
  graceDaysOverride?: number | null;
  subscription?: { status?: "active" | "past_due" | "suspended" | "cancelled"; seats?: number; start?: string; end?: string } | null;
};

describe.skipIf(!url)("Licence activation and refresh with PostgreSQL", () => {
  let db: PrismaClient;
  let privateKey: KeyObject;
  let keyring: Map<string, KeyObject>;
  let clock: Date;

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url });
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE "IssuedToken", "Installation", "LicenseKey", "Subscription", "Firm", "Plan" CASCADE');
    privateKey = generateKeyPairSync("ed25519").privateKey;
    keyring = new Map([[KEY_ID, publicKeyFromRaw(rawPublicKey(privateKey))]]);
    clock = NOW;
  });

  async function seed(opts: SeedOptions = {}): Promise<{ firmId: string; licenseId: string }> {
    const plan = await db.plan.create({
      data: { code: "pro", name: "Pro", perSeatMonthlyPaise: 100_000n, perSeatAnnualPaise: 1_000_000n, graceDays: 10 },
    });
    const firm = await db.firm.create({
      data: {
        name: "Test Firm (TEST)",
        contactEmail: "ops@example.invalid",
        stateCode: "27",
        status: opts.firmStatus ?? "active",
        graceDaysOverride: opts.graceDaysOverride ?? null,
      },
    });
    if (opts.subscription !== null) {
      const s = opts.subscription ?? {};
      await db.subscription.create({
        data: {
          firmId: firm.id,
          planId: plan.id,
          seats: s.seats ?? 5,
          interval: "year",
          anchorDay: 1,
          status: s.status ?? "active",
          currentPeriodStart: new Date(`${s.start ?? "2026-04-01"}T00:00:00Z`),
          currentPeriodEnd: new Date(`${s.end ?? "2027-04-01"}T00:00:00Z`),
        },
      });
    }
    const licenseId = generateLicenseId();
    await db.licenseKey.create({ data: { id: licenseId, firmId: firm.id, keyHash: hashLicenseKey(KEY), last4: licenseKeyLast4(KEY) } });
    return { firmId: firm.id, licenseId };
  }

  function deps(): LicensingDeps {
    return { repo: new PrismaLicensingRepo(db), signingKey: { keyId: KEY_ID, privateKey }, now: () => clock, defaultGraceDays: 15 };
  }

  function activate(installationId: string, appVersion = "0.1.0", key = KEY): Promise<LicensingResult> {
    return activateLicense({ license_key: key, installation_id: installationId, app_version: appVersion }, deps());
  }

  function refresh(licenseId: string, installationId: string, seatsInUse = 1, appVersion = "0.1.0"): Promise<LicensingResult> {
    return refreshLicense({ license_id: licenseId, installation_id: installationId, app_version: appVersion, seats_in_use: seatsInUse }, deps());
  }

  function tokenOf(r: LicensingResult): string {
    if (r.status !== 200) throw new Error(`expected 200, got ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token;
  }

  function decode(r: LicensingResult): Record<string, unknown> {
    return verifyEnvelope(tokenOf(r), "IPL1", keyring).payload;
  }

  describe("activate", () => {
    it("binds the installation, issues a signed licence and records only the token hash", async () => {
      const { firmId, licenseId } = await seed();
      const r = await activate("inst_A", "0.1.0", KEY.toLowerCase());
      expect(r.status).toBe(200);
      if (r.status !== 200) return;
      expect(r.body.server_time).toBe("2026-11-20T06:00:00Z");
      expect(decode(r)).toEqual({
        format: 1,
        key_id: KEY_ID,
        license_id: licenseId,
        firm_id: firmId,
        firm_name: "Test Firm (TEST)",
        plan: "pro",
        seats: 5,
        installation_id: "inst_A",
        issued_at: "2026-11-20T06:00:00Z",
        valid_from: "2026-03-31T18:30:00Z",
        valid_until: "2027-03-31T18:30:00Z",
        grace_days: 10,
        status: "active",
        updates_until: null,
      });

      const inst = await db.installation.findUniqueOrThrow({ where: { installationId: "inst_A" } });
      expect(inst).toMatchObject({ licenseKeyId: licenseId, appVersion: "0.1.0", seatsInUsePeak: 0, seatsInUseMax: 0 });
      expect(inst.lastSeenAt.toISOString()).toBe(NOW.toISOString());

      const issued = await db.issuedToken.findMany();
      expect(issued).toHaveLength(1);
      expect(issued[0]).toMatchObject({
        licenseKeyId: licenseId,
        installationId: "inst_A",
        reason: "activate",
        keyId: KEY_ID,
        status: "active",
        seats: 5,
        tokenSha256: sha256Hex(r.body.token),
      });
      expect(issued[0]!.validFrom.toISOString()).toBe("2026-03-31T18:30:00.000Z");
      expect(issued[0]!.validUntil?.toISOString()).toBe("2027-03-31T18:30:00.000Z");
    });

    it("is idempotent for the same installation and refuses another installation with 409", async () => {
      const { licenseId } = await seed();
      expect((await activate("inst_A", "0.1.0")).status).toBe(200);
      clock = new Date(NOW.getTime() + 60_000);
      const again = await activate("inst_A", "0.1.1");
      expect(decode(again)).toMatchObject({ license_id: licenseId, installation_id: "inst_A", status: "active" });

      const other = await activate("inst_B");
      expect(other).toEqual({ status: 409, body: { error: "already_bound", message: expect.any(String) } });

      const installations = await db.installation.findMany();
      expect(installations).toHaveLength(1);
      expect(installations[0]).toMatchObject({ installationId: "inst_A", licenseKeyId: licenseId, appVersion: "0.1.1" });
      expect(installations[0]!.lastSeenAt.toISOString()).toBe(clock.toISOString());
      expect((await db.issuedToken.findMany({ orderBy: { issuedAt: "asc" } })).map((t) => t.reason)).toEqual(["activate", "activate"]);
    });

    it("lets another installation activate after the key is unbound, and the old one can no longer refresh", async () => {
      const { licenseId } = await seed();
      expect((await activate("inst_A")).status).toBe(200);
      // what the portal's "unbind installation" action does
      await db.installation.update({ where: { installationId: "inst_A" }, data: { licenseKeyId: null } });

      expect(decode(await activate("inst_B"))).toMatchObject({ installation_id: "inst_B" });
      expect(await db.installation.findUniqueOrThrow({ where: { licenseKeyId: licenseId } })).toMatchObject({ installationId: "inst_B" });
      expect((await refresh(licenseId, "inst_A")).body).toMatchObject({ error: "installation_mismatch" });
      expect((await refresh(licenseId, "inst_B")).status).toBe(200);
    });

    it("refuses unknown and revoked keys with 404 and a licence without a subscription with 403, binding nothing", async () => {
      const { licenseId } = await seed();
      expect((await activate("inst_A", "0.1.0", "ZZZZ-ZZZZ-ZZZZ-ZZZZ")).body).toMatchObject({ error: "unknown_key" });

      await db.licenseKey.update({ where: { id: licenseId }, data: { status: "revoked", revokedAt: NOW } });
      expect(await activate("inst_A")).toMatchObject({ status: 404, body: { error: "unknown_key" } });

      await db.$executeRawUnsafe('TRUNCATE "IssuedToken", "Installation", "LicenseKey", "Subscription", "Firm", "Plan" CASCADE');
      await seed({ subscription: null });
      expect(await activate("inst_A")).toMatchObject({ status: 403, body: { error: "no_subscription" } });

      expect(await db.installation.count()).toBe(0);
      expect(await db.issuedToken.count()).toBe(0);
    });

    it.each([
      ["a suspended firm", { firmStatus: "suspended" }, "suspended"],
      ["a closed firm", { firmStatus: "closed" }, "suspended"],
      ["a suspended subscription", { subscription: { status: "suspended" } }, "suspended"],
      ["a cancelled subscription", { subscription: { status: "cancelled" } }, "suspended"],
      ["a past_due subscription", { subscription: { status: "past_due" } }, "active"],
    ] as const)("activates %s with a licence whose status is %s", async (_name, opts: SeedOptions, status) => {
      await seed(opts);
      const r = await activate("inst_A");
      expect(decode(r).status).toBe(status);
      expect(await db.issuedToken.findFirstOrThrow()).toMatchObject({ status });
    });

    it("signs the subscription's real term: an expired term gives a licence whose valid_until has passed", async () => {
      await seed({ subscription: { start: "2025-11-01", end: "2026-11-01" }, graceDaysOverride: 30 });
      const p = decode(await activate("inst_A"));
      expect(p).toMatchObject({ valid_until: "2026-10-31T18:30:00Z", grace_days: 30 });
      expect(Date.parse(p.valid_until as string)).toBeLessThan(Date.parse(p.issued_at as string));
    });
  });

  describe("refresh", () => {
    it("records version and peak seats and returns a newly signed licence that reflects a renewal", async () => {
      const { licenseId, firmId } = await seed();
      const first = tokenOf(await activate("inst_A"));

      // a renewal with a seat increase, as the payment webhook would apply it
      await db.subscription.update({ where: { firmId }, data: { seats: 8, currentPeriodEnd: new Date("2028-04-01T00:00:00Z") } });
      clock = new Date("2026-11-27T06:00:00Z");
      const r = await refresh(licenseId, "inst_A", 7, "0.2.0");
      const second = tokenOf(r);
      expect(second).not.toBe(first);
      expect(decode(r)).toMatchObject({
        license_id: licenseId,
        installation_id: "inst_A",
        seats: 8,
        issued_at: "2026-11-27T06:00:00Z",
        valid_until: "2028-03-31T18:30:00Z",
        status: "active",
      });

      clock = new Date("2026-12-04T06:00:00Z");
      expect((await refresh(licenseId, "inst_A", 3, "0.2.0")).status).toBe(200);
      const inst = await db.installation.findUniqueOrThrow({ where: { installationId: "inst_A" } });
      expect(inst).toMatchObject({ appVersion: "0.2.0", seatsInUsePeak: 3, seatsInUseMax: 7 });
      expect(inst.lastSeenAt.toISOString()).toBe("2026-12-04T06:00:00.000Z");

      const issued = await db.issuedToken.findMany({ orderBy: { issuedAt: "asc" } });
      expect(issued.map((t) => [t.reason, t.seats])).toEqual([
        ["activate", 5],
        ["refresh", 8],
        ["refresh", 8],
      ]);
      expect(new Set(issued.map((t) => t.tokenSha256)).size).toBe(3);
      expect(issued[1]!.tokenSha256).toBe(sha256Hex(second));
    });

    it("refuses an installation the licence is not bound to (409) and an unknown licence (404)", async () => {
      const { licenseId } = await seed();
      await activate("inst_A");
      expect(await refresh(licenseId, "inst_B", 2)).toMatchObject({ status: 409, body: { error: "installation_mismatch" } });
      expect(await refresh("lic_doesnotexist", "inst_A")).toMatchObject({ status: 404, body: { error: "unknown_license" } });
      // the refused refresh did not touch the bound installation or create one
      expect(await db.installation.findMany()).toEqual([expect.objectContaining({ installationId: "inst_A", seatsInUseMax: 0 })]);
      expect(await db.issuedToken.count()).toBe(1);
    });

    it.each([
      ["the key is revoked", (d: PrismaClient, ids: { firmId: string; licenseId: string }) =>
        d.licenseKey.update({ where: { id: ids.licenseId }, data: { status: "revoked", revokedAt: NOW } })],
      ["the firm is suspended", (d: PrismaClient, ids: { firmId: string; licenseId: string }) =>
        d.firm.update({ where: { id: ids.firmId }, data: { status: "suspended" } })],
      ["the subscription is suspended", (d: PrismaClient, ids: { firmId: string; licenseId: string }) =>
        d.subscription.update({ where: { firmId: ids.firmId }, data: { status: "suspended" } })],
      ["the subscription is cancelled", (d: PrismaClient, ids: { firmId: string; licenseId: string }) =>
        d.subscription.update({ where: { firmId: ids.firmId }, data: { status: "cancelled" } })],
    ])("reissues the licence as suspended when %s", async (_name, change) => {
      const ids = await seed();
      expect(decode(await activate("inst_A")).status).toBe("active");
      await change(db, ids);
      clock = new Date(NOW.getTime() + 3_600_000);
      const r = await refresh(ids.licenseId, "inst_A");
      expect(decode(r)).toMatchObject({ status: "suspended", installation_id: "inst_A" });
      const last = await db.issuedToken.findFirstOrThrow({ orderBy: { issuedAt: "desc" } });
      expect(last).toMatchObject({ reason: "refresh", status: "suspended" });
    });
  });

  describe("concurrency", () => {
    it("lets exactly one of several installations racing for one key bind it", async () => {
      const { licenseId } = await seed();
      const ids = ["inst_R0", "inst_R1", "inst_R2", "inst_R3", "inst_R4"];
      const results = await Promise.all(ids.map((id) => activate(id)));

      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
      for (const r of results) if (r.status === 409) expect(r.body.error).toBe("already_bound");
      const winner = ids[results.findIndex((r) => r.status === 200)]!;
      expect(decode(results.find((r) => r.status === 200)!).installation_id).toBe(winner);

      expect(await db.installation.findMany()).toEqual([expect.objectContaining({ installationId: winner, licenseKeyId: licenseId })]);
      expect(await db.issuedToken.findMany()).toEqual([expect.objectContaining({ installationId: winner, reason: "activate" })]);
    });

    it("treats concurrent activations from the same installation as one idempotent binding", async () => {
      const { licenseId } = await seed();
      const results = await Promise.all([0, 1, 2, 3, 4].map(() => activate("inst_A")));

      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      for (const r of results) expect(decode(r)).toMatchObject({ license_id: licenseId, installation_id: "inst_A" });
      expect(await db.installation.findMany()).toEqual([expect.objectContaining({ installationId: "inst_A", licenseKeyId: licenseId })]);
      expect(await db.issuedToken.count()).toBe(5);
    });

    it("never lowers the highest peak seat count under concurrent refreshes", async () => {
      const { licenseId } = await seed();
      await activate("inst_A");
      const seats = [3, 9, 1, 6, 2];
      const results = await Promise.all(seats.map((n) => refresh(licenseId, "inst_A", n)));
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);

      let inst = await db.installation.findUniqueOrThrow({ where: { installationId: "inst_A" } });
      expect(inst.seatsInUseMax).toBe(9);
      expect(seats).toContain(inst.seatsInUsePeak);

      await refresh(licenseId, "inst_A", 4);
      inst = await db.installation.findUniqueOrThrow({ where: { installationId: "inst_A" } });
      expect(inst).toMatchObject({ seatsInUsePeak: 4, seatsInUseMax: 9 });
      expect(await db.issuedToken.count()).toBe(7);
    });
  });
});
