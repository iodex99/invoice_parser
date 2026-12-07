import { getAppConfig, getSigningKey } from "../config";
import { prisma } from "../db";
import { PrismaLicensingRepo } from "./prisma-repo";
import type { LicensingDeps } from "./service";

export function licensingDeps(): LicensingDeps {
  return {
    repo: new PrismaLicensingRepo(prisma),
    signingKey: getSigningKey(),
    now: () => new Date(),
    defaultGraceDays: getAppConfig().defaultGraceDays,
  };
}
