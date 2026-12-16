/**
 * Server-side permission checks on every admin server action. The UI hides what a role cannot do, but the
 * actions must refuse on their own: these tests call them directly, with a real session lookup (cookie ->
 * hashed token -> session row) against a fake Prisma client.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { can, type AdminRole, type Permission } from "@/lib/auth/roles";

const TOKEN = "a".repeat(43);

const h = vi.hoisted(() => {
  const state = {
    role: "superadmin" as string,
    cookie: true,
    calls: [] as string[],
    args: {} as Record<string, unknown>,
    results: {} as Record<string, unknown>,
  };
  const prisma = new Proxy(
    {},
    {
      get: (_t, model: string) =>
        new Proxy(
          {},
          {
            get: (_m, method: string) =>
              async (args: unknown) => {
                const name = `${model}.${method}`;
                if (name === "adminSession.findUnique") {
                  const where = (args as { where: { tokenHash: string } }).where;
                  return { id: "s1", tokenHash: where.tokenHash, expiresAt: new Date(Date.now() + 3_600_000), adminUser: { id: "u1", email: "a@example.com", role: state.role, disabled: false } };
                }
                state.calls.push(name);
                state.args[name] = args;
                return state.results[name] ?? { id: "x1", firmId: "f1" };
              },
          },
        ),
    },
  );
  return { state, prisma };
});

vi.mock("@/lib/db", () => ({ prisma: h.prisma, paise: (v: bigint) => Number(v), paiseOrUndefined: (v: bigint | null) => (v === null ? undefined : Number(v)) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (h.state.cookie && name === "__Host-om_admin" ? { value: TOKEN } : undefined),
    set: vi.fn(),
    delete: vi.fn(),
  }),
  headers: async () => new Headers(),
}));

const actions = await import("@/app/admin/actions");

/** The permission each exported action needs (null: any signed-in admin). */
const REQUIRED: Record<string, Permission | null> = {
  logout: null,
  createFirm: "firms:write",
  setFirmStatus: "firms:write",
  setFirmGraceDays: "firms:write",
  createPlan: "plans:write",
  setPlanActive: "plans:write",
  startSubscription: "billing:write",
  cancelPendingSubscription: "billing:write",
  changeFreePlan: "billing:write",
  updatePricing: "billing:write",
  setSubscriptionStatus: "billing:write",
  scheduleSeatDecrease: "billing:write",
  createOrder: "billing:write",
  createLicenseKey: "licenses:write",
  revokeLicenseKey: "licenses:write",
  unbindInstallation: "licenses:write",
  issueOfflineLicenseFile: "licenses:write",
  createNotification: "notifications:write",
  createRelease: "releases:write",
  rollbackRelease: "releases:write",
};

const ROLES: AdminRole[] = ["superadmin", "support", "finance"];

type AnyAction = (...args: unknown[]) => Promise<unknown>;

/** Server actions bound to a form take (formData); those used with useActionState take (prevState, formData). */
function call(name: string, fd: FormData): Promise<unknown> {
  const fn = (actions as unknown as Record<string, AnyAction>)[name]!;
  return fn.length >= 2 ? fn({}, fd) : fn(fd);
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

beforeEach(() => {
  h.state.role = "superadmin";
  h.state.cookie = true;
  h.state.calls = [];
  h.state.args = {};
  h.state.results = {};
});

describe("admin server actions: server-side permission checks", () => {
  it("every exported action has a declared permission", () => {
    expect(Object.keys(actions).sort()).toEqual(Object.keys(REQUIRED).sort());
  });

  for (const role of ROLES) {
    for (const [name, perm] of Object.entries(REQUIRED)) {
      if (perm === null || can(role, perm)) continue;
      it(`${role} cannot ${name} (needs ${perm})`, async () => {
        h.state.role = role;
        let outcome: unknown;
        try {
          outcome = await call(name, form({ firmId: "f1", licenseId: "lic_x", planId: "p1", releaseId: "r1" }));
        } catch (e) {
          outcome = e;
        }
        const message = outcome instanceof Error ? outcome.message : (outcome as { error?: string }).error;
        expect(message).toMatch(/Forbidden/);
        expect(h.state.calls).toEqual([]);
      });
    }
  }

  it("redirects to /login without a session instead of reporting an error string", async () => {
    h.state.cookie = false;
    for (const name of Object.keys(REQUIRED)) {
      const outcome = await call(name, form({ firmId: "f1" })).then(
        (v) => ({ resolved: v }),
        (e: unknown) => ({ rejected: (e as { digest?: string }).digest ?? String(e) }),
      );
      expect(outcome, name).toEqual({ rejected: expect.stringMatching(/^NEXT_REDIRECT;.*\/login/) });
    }
    expect(h.state.calls).toEqual([]);
  });
});

describe("subscription status", () => {
  it("does not turn a subscription that waits for its first payment into an active licence", async () => {
    h.state.results["subscription.findUniqueOrThrow"] = { id: "s1", firmId: "f1", status: "pending" };
    await expect(call("setSubscriptionStatus", form({ firmId: "f1", status: "active" }))).rejects.toThrow(/first payment/);
    expect(h.state.calls).toEqual(["subscription.findUniqueOrThrow"]);
  });

  it("changes the status of a running subscription", async () => {
    h.state.results["subscription.findUniqueOrThrow"] = { id: "s1", firmId: "f1", status: "active" };
    await call("setSubscriptionStatus", form({ firmId: "f1", status: "suspended" }));
    expect(h.state.calls).toEqual(["subscription.findUniqueOrThrow", "subscription.update"]);
  });
});

describe("starting a subscription: Razorpay is the only way to pay", () => {
  const plan = (kind: string) => ({ id: "p1", kind, minSeats: 1, maxSeats: null, termCount: kind === "free" ? 30 : null, termUnit: "day", updatesMonths: null });
  const start = { firmId: "f1", planId: "p1", seats: "3", interval: "year", startDate: "" };
  const created = () => (h.state.args["subscription.create"] as { data: { status: string; currentPeriodEnd: Date | null } }).data;

  it.each(["recurring", "one_time"])("a paid (%s) plan waits for its first payment, with no term yet", async (kind) => {
    h.state.results["plan.findUniqueOrThrow"] = plan(kind);
    await call("startSubscription", form(start));
    expect(created().status).toBe("pending");
    expect(created().currentPeriodEnd).toBeNull();
  });

  it("ignores an old form's request to start a paid plan now (paid offline)", async () => {
    h.state.results["plan.findUniqueOrThrow"] = plan("recurring");
    await call("startSubscription", form({ ...start, startsWhen: "now" }));
    expect(created().status).toBe("pending");
  });

  it("refuses a start date for a paid plan: it starts on the payment date", async () => {
    h.state.results["plan.findUniqueOrThrow"] = plan("recurring");
    await expect(call("startSubscription", form({ ...start, startDate: "2026-12-01" }))).rejects.toThrow(/first payment/);
    expect(h.state.calls).toEqual(["plan.findUniqueOrThrow"]);
  });

  it("starts a free plan (a trial) at once, on the chosen date", async () => {
    h.state.results["plan.findUniqueOrThrow"] = plan("free");
    await call("startSubscription", form({ ...start, startDate: "2026-12-01" }));
    expect(created().status).toBe("active");
    expect(created().currentPeriodEnd?.toISOString().slice(0, 10)).toBe("2026-12-31");
  });
});

describe("createPlan validation", () => {
  const base = { code: "pro", name: "Pro", perSeatMonthly: "999", perSeatAnnual: "9990", baseFeeMonthly: "", baseFeeAnnual: "", minSeats: "1", maxSeats: "", graceDays: "15", kind: "recurring", oneTimePerSeat: "", oneTimeBaseFee: "", setupFee: "", termCount: "", termUnit: "month", updatesMonths: "", updatesRenewal: "" };
  const once = { ...base, kind: "one_time", perSeatMonthly: "", perSeatAnnual: "", oneTimePerSeat: "15000", updatesMonths: "12", updatesRenewal: "4000" };

  it("creates a well-formed plan", async () => {
    await call("createPlan", form(base));
    expect(h.state.calls).toEqual(["plan.create"]);
  });

  it("creates one-time and free plans, with or without an end date", async () => {
    await call("createPlan", form(once));
    await call("createPlan", form({ ...once, termCount: "3", termUnit: "year", updatesMonths: "", updatesRenewal: "" }));
    await call("createPlan", form({ ...base, kind: "free", perSeatMonthly: "", perSeatAnnual: "", termCount: "30", termUnit: "day", setupFee: "2500" }));
    expect(h.state.calls).toEqual(["plan.create", "plan.create", "plan.create"]);
  });

  it("refuses a plan whose fields do not fit its kind", async () => {
    await expect(call("createPlan", form({ ...base, perSeatMonthly: "" }))).rejects.toThrow(/perSeatMonthly/);
    await expect(call("createPlan", form({ ...base, termCount: "12" }))).rejects.toThrow(/termCount/);
    await expect(call("createPlan", form({ ...once, oneTimePerSeat: "" }))).rejects.toThrow(/oneTimePerSeat/);
    await expect(call("createPlan", form({ ...once, updatesMonths: "" }))).rejects.toThrow(/updatesRenewal/);
    await expect(call("createPlan", form({ ...once, termCount: "0" }))).rejects.toThrow(/termCount/);
    await expect(call("createPlan", form({ ...base, kind: "free", perSeatMonthly: "", perSeatAnnual: "", updatesMonths: "6" }))).rejects.toThrow(/updatesMonths/);
    await expect(call("createPlan", form({ ...base, kind: "lifetime" }))).rejects.toThrow(/kind/);
    expect(h.state.calls).toEqual([]);
  });

  it("refuses a seat maximum below the minimum (the plan could never be quoted)", async () => {
    await expect(call("createPlan", form({ ...base, minSeats: "5", maxSeats: "2" }))).rejects.toThrow(/maxSeats/);
    await expect(call("createPlan", form({ ...base, maxSeats: "0" }))).rejects.toThrow(/maxSeats/);
    expect(h.state.calls).toEqual([]);
  });

  it.each(["", " ", "1e1", "0x0F", "15.0", "+15", "-0"])("refuses grace days %j instead of coercing it to a number", async (graceDays) => {
    await expect(call("createPlan", form({ ...base, graceDays }))).rejects.toThrow(/graceDays/);
    expect(h.state.calls).toEqual([]);
  });
});
