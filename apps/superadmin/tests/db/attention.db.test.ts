/**
 * The admin dashboard's "Needs attention" query against PostgreSQL (CI job "control plane database").
 * Every table it uses is emptied first.
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAttention } from "@/lib/attention";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-12-07T06:00:00Z"); // 07-12-2026 IST
const day = (s: string): Date => new Date(`${s}T00:00:00.000Z`);

describe.skipIf(!url)("dashboard attention with PostgreSQL", () => {
  let db: PrismaClient;
  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url });
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE "IssuedToken", "Installation", "LicenseKey", "Subscription", "Firm", "Plan" CASCADE');
  });

  it("lists due, overdue, suspended and quiet firms and nothing else", async () => {
    const plan = await db.plan.create({
      data: { code: "pro", name: "Pro", perSeatMonthlyPaise: 100_000n, perSeatAnnualPaise: 1_000_000n },
    });
    const mk = async (name: string, status: "active" | "past_due" | "suspended" | "cancelled", end: string) => {
      const firm = await db.firm.create({ data: { name, contactEmail: `${name.toLowerCase()}@example.invalid`, stateCode: "27" } });
      await db.subscription.create({
        data: {
          firmId: firm.id,
          planId: plan.id,
          seats: 2,
          interval: "month",
          anchorDay: 1,
          status,
          currentPeriodStart: day("2026-11-01"),
          currentPeriodEnd: day(end),
        },
      });
      return firm;
    };
    const due = await mk("Due", "active", "2026-12-15");
    await mk("Fine", "active", "2027-02-01");
    await mk("Overdue", "past_due", "2026-12-30");
    await mk("Stopped", "suspended", "2027-01-01");
    await mk("Gone", "cancelled", "2026-11-01");
    // an installation of "Due" that last checked in 40 days ago, and a fresh one of "Fine"
    const key = await db.licenseKey.create({ data: { id: "lic_quiet", firmId: due.id, keyHash: "a".repeat(64), last4: "AAAA" } });
    await db.installation.create({
      data: { installationId: "inst-quiet", licenseKeyId: key.id, appVersion: "0.1.0", lastSeenAt: new Date("2026-10-28T10:00:00Z") },
    });

    const items = await loadAttention(db, NOW);
    expect(items.map((i) => [i.firmName, i.severity])).toEqual([
      ["Stopped", "critical"],
      ["Due", "warning"],
      ["Overdue", "warning"],
      ["Due", "info"],
    ]);
    expect(items.find((i) => i.severity === "info")!.text).toBe("Renewal due in 8 days (15-12-2026).");
  });
});
