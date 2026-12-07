import { Prisma, type PrismaClient } from "@prisma/client";
import { dbDateToIst } from "../ist";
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
          periodEnd: dbDateToIst(sub.currentPeriodEnd),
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
      return await this.db.$transaction(
        async (tx) => {
          const current = await tx.installation.findUnique({ where: { licenseKeyId: licenseId } });
          if (current && current.installationId !== installationId) return "conflict" as const;
          await tx.installation.upsert({
            where: { installationId },
            create: { installationId, licenseKeyId: licenseId, appVersion, lastSeenAt: now },
            update: { licenseKeyId: licenseId, appVersion, lastSeenAt: now },
          });
          return "ok" as const;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (e) {
      // A concurrent activation won the unique(licenseKeyId) race, or serialization failed.
      if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2002" || e.code === "P2034")) return "conflict";
      throw e;
    }
  }

  async recordRefresh(installationId: string, appVersion: string, seatsInUse: number, now: Date): Promise<void> {
    const inst = await this.db.installation.findUnique({ where: { installationId } });
    if (!inst) return;
    await this.db.installation.update({
      where: { installationId },
      data: { appVersion, lastSeenAt: now, seatsInUsePeak: seatsInUse, seatsInUseMax: Math.max(inst.seatsInUseMax, seatsInUse) },
    });
  }

  async recordIssuedToken(t: IssuedTokenRecord): Promise<void> {
    await this.db.issuedToken.create({ data: t });
  }
}
