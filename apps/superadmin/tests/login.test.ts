/** The login server action: TOTP replay protection must hold even for two sign-ins racing with one code. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { totp } from "@/lib/auth/totp";

const SECRET = "JBSWY3DPEHPK3PXP";

const h = vi.hoisted(() => {
  const user = { id: "u1", email: "a@example.com", passwordHash: "x", totpSecretEnc: "sealed", lastTotpStep: null as number | null, failedLogins: 0, lockedUntil: null as Date | null, disabled: false };
  const sessions: string[] = [];
  /** A row update applied atomically (as PostgreSQL would), honouring the `where` conditions the action passes. */
  function matches(where: Record<string, unknown>): boolean {
    if (where.id !== undefined && where.id !== user.id) return false;
    const or = where.OR as Record<string, unknown>[] | undefined;
    if (or && !or.some((c) => matches(c))) return false;
    if ("lastTotpStep" in where) {
      const cond = where.lastTotpStep;
      if (cond === null) return user.lastTotpStep === null;
      const lt = (cond as { lt?: number }).lt;
      if (lt !== undefined && !(user.lastTotpStep !== null && user.lastTotpStep < lt)) return false;
    }
    return true;
  }
  const prisma = {
    adminUser: {
      // Both racing requests read the row before either writes.
      findUnique: vi.fn(async () => ({ ...user })),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(user, data)),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!matches(where)) return { count: 0 };
        Object.assign(user, data);
        return { count: 1 };
      }),
    },
  };
  return { user, sessions, prisma };
});

vi.mock("@/lib/db", () => ({ prisma: h.prisma }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/lib/auth/password", () => ({ DUMMY_HASH: "x", verifyPassword: vi.fn(async () => true) }));
vi.mock("@/lib/auth/secretbox", () => ({ openSecret: () => "JBSWY3DPEHPK3PXP" }));
vi.mock("@/lib/auth/session", () => ({ createSession: vi.fn(async (id: string) => void h.sessions.push(id)) }));
vi.mock("@/lib/config", () => ({ getAppConfig: () => ({ trustProxy: false }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const { login } = await import("@/app/login/actions");

function form(code: string): FormData {
  const fd = new FormData();
  fd.set("email", "a@example.com");
  fd.set("password", "correct horse battery");
  fd.set("totp", code);
  return fd;
}

async function attempt(code: string): Promise<string> {
  try {
    const r = await login({}, form(code));
    return r.error ?? "no error";
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? "";
    return digest.startsWith("NEXT_REDIRECT") ? "signed in" : String(e);
  }
}

beforeEach(() => {
  h.user.lastTotpStep = null;
  h.user.failedLogins = 0;
  h.user.lockedUntil = null;
  h.sessions.length = 0;
});

describe("login TOTP replay protection", () => {
  it("signs in once with a fresh code and refuses the same code afterwards", async () => {
    const code = totp(SECRET, Date.now());
    expect(await attempt(code)).toBe("signed in");
    expect(await attempt(code)).toMatch(/Invalid/);
    expect(h.sessions).toEqual(["u1"]);
  });

  it("lets only one of two concurrent sign-ins with the same code through", async () => {
    const code = totp(SECRET, Date.now());
    const results = await Promise.all([attempt(code), attempt(code)]);
    expect(results.filter((r) => r === "signed in")).toHaveLength(1);
    expect(h.sessions).toEqual(["u1"]);
  });
});

describe("login form state after a failure", () => {
  it("echoes the email back (so the form keeps it) but never the password or code", async () => {
    const r = await login({}, form("000000"));
    expect(r.error).toMatch(/Invalid/);
    expect(r).toEqual({ error: r.error, email: "a@example.com" });
    expect(JSON.stringify(r)).not.toContain("correct horse battery");
    expect(JSON.stringify(r)).not.toContain("000000");
  });
});
