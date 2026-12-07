import type { Prisma } from "@prisma/client";
import { prisma } from "./db";

/** Appends to the admin audit log. Never pass secrets (plaintext keys, passwords, TOTP codes). */
export async function audit(
  adminUserId: string | null,
  action: string,
  target: { type?: string; id?: string } = {},
  details?: Prisma.InputJsonValue,
): Promise<void> {
  await prisma.adminAuditLog.create({
    data: { adminUserId, action, targetType: target.type ?? null, targetId: target.id ?? null, ...(details !== undefined ? { details } : {}) },
  });
}
