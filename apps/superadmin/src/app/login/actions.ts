"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { DUMMY_HASH, verifyPassword } from "@/lib/auth/password";
import { openSecret } from "@/lib/auth/secretbox";
import { createSession } from "@/lib/auth/session";
import { verifyTotp } from "@/lib/auth/totp";
import { getAppConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { formFields } from "@/lib/forms";
import { clientIp, limiters } from "@/lib/rate-limit";

export interface LoginState {
  error?: string;
  /** The email as typed, echoed back after a failed attempt so the form keeps it. Never the password or code. */
  email?: string;
}

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const GENERIC = "Invalid email, password or code, or the account is locked.";

const loginSchema = z
  .object({
    email: z.string().email().max(200),
    password: z.string().min(1).max(200),
    totp: z.string().regex(/^\d{6}$/),
  })
  .strict();

export async function login(_prev: LoginState, fd: FormData): Promise<LoginState> {
  const typed = fd.get("email");
  const email0 = typeof typed === "string" ? typed.trim().slice(0, 200) : "";
  const fail = (error: string): LoginState => ({ error, email: email0 });
  const h = await headers();
  if (limiters.login.take(clientIp(h, getAppConfig().trustProxy)) > 0) return fail("Too many attempts. Try again in a few minutes.");
  const parsed = loginSchema.safeParse(formFields(fd, ["email", "password", "totp"]));
  if (!parsed.success) return fail(GENERIC);
  const { email, password, totp } = parsed.data;

  const user = await prisma.adminUser.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) {
    await verifyPassword(password, DUMMY_HASH); // uniform timing
    return fail(GENERIC);
  }
  const now = new Date();
  if (user.disabled || (user.lockedUntil && user.lockedUntil > now)) return fail(GENERIC);

  const passwordOk = await verifyPassword(password, user.passwordHash);
  let step: number | null = null;
  if (passwordOk) {
    try {
      step = verifyTotp(openSecret(user.totpSecretEnc), totp, now.getTime(), user.lastTotpStep);
    } catch {
      step = null;
    }
  }
  if (!passwordOk || step === null) {
    const failed = user.failedLogins + 1;
    await prisma.adminUser.update({
      where: { id: user.id },
      data: { failedLogins: failed >= MAX_FAILED ? 0 : failed, lockedUntil: failed >= MAX_FAILED ? new Date(now.getTime() + LOCK_MINUTES * 60_000) : user.lockedUntil },
    });
    await audit(user.id, failed >= MAX_FAILED ? "login.locked" : "login.failed");
    return fail(GENERIC);
  }

  // Claim the TOTP step atomically: two sign-ins racing with the same code both passed the check against the
  // lastTotpStep they read, so only the one whose conditional update lands may get a session.
  const claimed = await prisma.adminUser.updateMany({
    where: { id: user.id, OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: step } }] },
    data: { failedLogins: 0, lockedUntil: null, lastTotpStep: step, lastLoginAt: now },
  });
  if (claimed.count !== 1) {
    await audit(user.id, "login.failed");
    return fail(GENERIC);
  }
  await createSession(user.id);
  await audit(user.id, "login");
  redirect("/admin");
}
