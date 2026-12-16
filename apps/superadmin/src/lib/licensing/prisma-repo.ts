import { Prisma, type PrismaClient } from "@prisma/client";
import { dbDateToIst } from "../ist";
import { compareSemver } from "../releases/semver";
import type { IssuedTokenRecord, LicenseRecord, LicensingRepo } from "./service";

const include = {
  firm: { include: { subscription: { include: { plan: true } } } },
  installation: true,
} satisfies Prisma.LicenseKeyInclude;

type Row = Prisma.LicenseKeyGetPayload<{ include: typeof include }>;

function toRecord(row: Row): LicenseRecord {
  const sub = row.firm.subscription;
  return {
    id: row.id,
    status: row.status,
    firm: { id: row.firm.id, name: row.firm.name, status: row.firm.status, graceDaysOverride: row.firm.graceDaysOverride },
    subscription: sub
      ? {
          status: sub.status,
          seats: sub.seats,
          planCode: sub.plan.code,
          planGraceDays: sub.plan.graceDays,
          periodStart: dbDateToIst(sub.currentPeriodStart),
          periodEnd: sub.currentPeriodEnd ? dbDateToIst(sub.currentPeriodEnd) : null,
          updatesUntil: sub.updatesUntil ? dbDateToIst(sub.updatesUntil) : null,
        }
      : null,
    boundInstallationId: row.installation?.installationId ?? null,
  };
}

export class PrismaLicensingRepo implements LicensingRepo {
  constructor(private readonly db: PrismaClient) {}

  async findLicenseByKeyHash(keyHash: string): Promise<LicenseRecord | null> {
    const row = await this.db.licenseKey.findUnique({ where: { keyHash }, include });
    return row ? toRecord(row) : null;
  }

  async findLicenseById(licenseId: string): Promise<LicenseRecord | null> {
    const row = await this.db.licenseKey.findUnique({ where: { id: licenseId }, include });
    return row ? toRecord(row) : null;
  }

  async bindInstallation(licenseId: string, installationId: string, appVersion: string, now: Date): Promise<"ok" | "conflict"> {
    try {
      return await this.db.$transaction(async (tx) => {
        // Lock the licence row first: concurrent activations of one key apply one after the other, so the later one
        // sees the earlier binding (same installation: idempotent re-activation; another installation: conflict)
        // instead of failing with a serialization error and being reported as "already bound".
        await tx.$queryRaw`SELECT "id" FROM "LicenseKey" WHERE "id" = ${licenseId} FOR UPDATE`;
        const current = await tx.installation.findUnique({ where: { licenseKeyId: licenseId } });
        if (current && current.installationId !== installationId) return "conflict" as const;
        await tx.installation.upsert({
          where: { installationId },
          create: { installationId, licenseKeyId: licenseId, appVersion, lastSeenAt: now },
          update: { licenseKeyId: licenseId, appVersion, lastSeenAt: now },
        });
        return "ok" as const;
      });
    } catch (e) {
      // Defensive: a unique(licenseKeyId) or unique(installationId) race that the row lock does not cover.
      if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2002" || e.code === "P2034")) return "conflict";
      throw e;
    }
  }

  async recordRefresh(installationId: string, appVersion: string, seatsInUse: number, now: Date): Promise<void> {
    const r = await this.db.installation.updateMany({
      where: { installationId },
      data: { appVersion, lastSeenAt: now, seatsInUsePeak: seatsInUse },
    });
    if (r.count === 0) return;
    // A conditional update rather than read-then-write, so concurrent refreshes cannot lower the highest peak.
    await this.db.installation.updateMany({
      where: { installationId, seatsInUseMax: { lt: seatsInUse } },
      data: { seatsInUseMax: seatsInUse },
    });
  }

  async recordIssuedToken(t: IssuedTokenRecord): Promise<void> {
    await this.db.issuedToken.create({ data: t });
  }

  async currentStableRelease(): Promise<{ version: string; minSupportedVersion: string; releasedAt: Date } | null> {
    const rows = await this.db.release.findMany({
      where: { channel: "stable", rolledBack: false },
      select: { version: true, minSupportedVersion: true, releasedAt: true },
    });
    rows.sort((a, b) => compareSemver(b.version, a.version));
    return rows[0] ?? null;
  }
}
