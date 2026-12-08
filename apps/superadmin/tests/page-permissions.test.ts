/** Pages answer a role without permission with the 403 page (forbidden()), not a server error; actions still refuse. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ role: "support" }));

vi.mock("@/lib/db", () => ({
  prisma: {
    adminSession: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) => ({
        id: "s1",
        tokenHash: where.tokenHash,
        expiresAt: new Date(Date.now() + 3_600_000),
        adminUser: { id: "u1", email: "a@example.com", role: h.role, disabled: false },
      }),
    },
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "a".repeat(43) }), set: vi.fn(), delete: vi.fn() }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
  forbidden: () => {
    throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;403"), { digest: "NEXT_HTTP_ERROR_FALLBACK;403" });
  },
}));

const { ForbiddenError, requireAdmin, requirePageAdmin } = await import("@/lib/auth/session");

beforeEach(() => {
  h.role = "support";
});

describe("requirePageAdmin", () => {
  it("renders the 403 page for a role without the permission", async () => {
    await expect(requirePageAdmin("payments:read")).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" });
  });

  it("returns the admin when the role has the permission", async () => {
    await expect(requirePageAdmin("firms:read")).resolves.toMatchObject({ role: "support" });
    h.role = "finance";
    await expect(requirePageAdmin("payments:read")).resolves.toMatchObject({ role: "finance" });
  });
});

describe("requireAdmin (server actions)", () => {
  it("still refuses with an error for a role without the permission", async () => {
    await expect(requireAdmin("billing:write")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(requireAdmin("billing:write")).rejects.toThrow(/Forbidden/);
  });
});
