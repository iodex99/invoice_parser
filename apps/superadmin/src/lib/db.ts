import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/** Shared Prisma client (one per process; reused across hot reloads in development). */
export const prisma: PrismaClient = globalForPrisma.prisma ?? new PrismaClient({ log: ["warn", "error"] });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

/** Converts a BigInt paise column to a number, refusing values outside the safe integer range. */
export function paise(v: bigint): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) throw new Error("amount out of range");
  return Number(v);
}

export function paiseOrUndefined(v: bigint | null): number | undefined {
  return v === null ? undefined : paise(v);
}
