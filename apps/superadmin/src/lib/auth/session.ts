/**
 * Admin sessions: a random 32-byte token in an httpOnly, Secure, SameSite=Strict cookie
 * (__Host- prefix: host-only, path=/). Only sha256(token) is stored server-side.
 */
import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAppConfig } from "../config";
import { prisma } from "../db";
import { sha256Hex } from "../license-key";
import { can, type AdminRole, type Permission } from "./roles";

import { SESSION_COOKIE } from "./cookie";
export { SESSION_COOKIE };

export interface AdminContext {
  id: string;
  email: string;
  role: AdminRole;
  sessionId: string;
}

export async function createSession(adminUserId: string): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  const ttlMs = getAppConfig().sessionTtlHours * 3_600_000;
  const expiresAt = new Date(Date.now() + ttlMs);
  await prisma.adminSession.create({ data: { tokenHash: sha256Hex(token), adminUserId, expiresAt } });
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, { httpOnly: true, secure: true, sameSite: "strict", path: "/", expires: expiresAt });
}

export async function getAdmin(): Promise<AdminContext | null> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const session = await prisma.adminSession.findUnique({ where: { tokenHash: sha256Hex(token) }, include: { adminUser: true } });
  if (!session || session.expiresAt.getTime() <= Date.now() || session.adminUser.disabled) return null;
  return { id: session.adminUser.id, email: session.adminUser.email, role: session.adminUser.role, sessionId: session.id };
}

/** For server components and actions: the signed-in admin with the permission, else redirect/throw. */
export async function requireAdmin(permission?: Permission): Promise<AdminContext> {
  const admin = await getAdmin();
  if (!admin) redirect("/login");
  if (permission && !can(admin.role, permission)) throw new Error("Forbidden: your role does not allow this action");
  return admin;
}

export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await prisma.adminSession.deleteMany({ where: { tokenHash: sha256Hex(token) } });
  jar.delete(SESSION_COOKIE);
}
