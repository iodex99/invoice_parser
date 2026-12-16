"use server";

/**
 * Admin mutations. Every action re-checks the session and role server-side, validates its input
 * with zod, recomputes money server-side (never trusting submitted amounts) and writes an audit
 * log entry. CSRF: SameSite=Strict session cookie + same-origin check in middleware + Next's
 * built-in Server Action origin check.
 */
import { randomBytes } from "node:crypto";
import { isValidGstin, isValidStateCode, nextPeriodEnd, parseIstDate, toIstDate } from "@invoice-parser/billing-engine";
import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect, unstable_rethrow } from "next/navigation";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { destroySession, requireAdmin } from "@/lib/auth/session";
import { planTerm, quotePlanChange, quotePurchase, quoteRenewal, quoteSeatChange, quoteSetupFee, quoteUpdatesRenewal, type Quote } from "@/lib/billing";
import { getAppConfig, loadRazorpayConfig } from "@/lib/config";
import { prisma } from "@/lib/db";
import { formFields, intField, optionalRupeesField, rupeesField, zodMessage } from "@/lib/forms";
import { istToDbDate } from "@/lib/ist";
import { generateLicenseId, generateLicenseKey, hashLicenseKey, licenseKeyLast4, sha256Hex } from "@/lib/license-key";
import { addMonths, termEnd } from "@/lib/payments/intent";
import { createRazorpayOrder } from "@/lib/payments/razorpay-client";
import { licensingDeps } from "@/lib/licensing/deps";
import { issueOfflineLicense } from "@/lib/licensing/service";
import { installationId as installationIdSchema } from "@/lib/schemas";
import { setupFeeForNewOrder } from "@/lib/setup-fee";
import { artifactHostAllowed } from "@/lib/releases/manifest";
import { artifactSchema, semver } from "@/lib/schemas";

function parse<S extends z.ZodTypeAny>(schema: S, fd: FormData, names: readonly string[]): z.infer<S> {
  const r = schema.safeParse(formFields(fd, names));
  if (!r.success) throw new Error(zodMessage(r.error));
  return r.data;
}

const id = z.string().min(1).max(64);

// ---- Session ------------------------------------------------------------------------------

export async function logout(): Promise<void> {
  const admin = await requireAdmin();
  await audit(admin.id, "logout");
  await destroySession();
  redirect("/login");
}

// ---- Firms --------------------------------------------------------------------------------

const firmSchema = z
  .object({
    name: z.string().min(2).max(200),
    contactEmail: z.string().email().max(200),
    contactPhone: z.string().max(20).regex(/^[0-9+ -]*$/).optional().default(""),
    gstin: z.string().max(15).optional().default(""),
    stateCode: z.string().refine(isValidStateCode, "invalid GST state code"),
    billingAddress: z.string().max(500).optional().default(""),
  })
  .strict();

export async function createFirm(fd: FormData): Promise<void> {
  const admin = await requireAdmin("firms:write");
  const f = parse(firmSchema, fd, ["name", "contactEmail", "contactPhone", "gstin", "stateCode", "billingAddress"]);
  const gstin = f.gstin.toUpperCase();
  if (gstin && !isValidGstin(gstin)) throw new Error("GSTIN is not valid (check digit or format)");
  if (gstin && gstin.slice(0, 2) !== f.stateCode) throw new Error("GSTIN state code does not match the firm's state");
  const firm = await prisma.firm.create({
    data: {
      name: f.name,
      contactEmail: f.contactEmail.toLowerCase(),
      contactPhone: f.contactPhone || null,
      gstin: gstin || null,
      stateCode: f.stateCode,
      billingAddress: f.billingAddress || null,
    },
  });
  await audit(admin.id, "firm.create", { type: "firm", id: firm.id });
  redirect(`/admin/firms/${firm.id}`);
}

export async function setFirmStatus(fd: FormData): Promise<void> {
  const admin = await requireAdmin("firms:write");
  const f = parse(z.object({ firmId: id, status: z.enum(["active", "suspended", "closed"]) }), fd, ["firmId", "status"]);
  await prisma.firm.update({ where: { id: f.firmId }, data: { status: f.status } });
  await audit(admin.id, "firm.status", { type: "firm", id: f.firmId }, { status: f.status });
  revalidatePath(`/admin/firms/${f.firmId}`);
}

export async function setFirmGraceDays(fd: FormData): Promise<void> {
  const admin = await requireAdmin("firms:write");
  const f = parse(z.object({ firmId: id, graceDays: z.string().regex(/^\d{0,3}$/) }), fd, ["firmId", "graceDays"]);
  const graceDaysOverride = f.graceDays === "" ? null : Number(f.graceDays);
  await prisma.firm.update({ where: { id: f.firmId }, data: { graceDaysOverride } });
  await audit(admin.id, "firm.grace_days", { type: "firm", id: f.firmId }, { graceDaysOverride });
  revalidatePath(`/admin/firms/${f.firmId}`);
}

// ---- Plans --------------------------------------------------------------------------------

const planSchema = z
  .object({
    code: z.string().regex(/^[a-z0-9_-]{2,32}$/, "lower-case code"),
    name: z.string().min(2).max(100),
    perSeatMonthly: optionalRupeesField,
    perSeatAnnual: optionalRupeesField,
    baseFeeMonthly: optionalRupeesField,
    baseFeeAnnual: optionalRupeesField,
    minSeats: intField(1, 10_000),
    maxSeats: z.string().regex(/^\d{0,6}$/),
    graceDays: intField(0, 365),
    kind: z.enum(["recurring", "one_time", "free"]),
    oneTimePerSeat: optionalRupeesField,
    oneTimeBaseFee: optionalRupeesField,
    setupFee: optionalRupeesField,
    termCount: z.string().regex(/^\d{0,4}$/),
    termUnit: z.enum(["day", "month", "year"]),
    updatesMonths: z.string().regex(/^\d{0,4}$/),
    updatesRenewal: optionalRupeesField,
  })
  .strict()
  .refine((p) => p.kind !== "recurring" || (p.perSeatMonthly !== null && p.perSeatAnnual !== null), {
    path: ["perSeatMonthly"],
    message: "a recurring plan needs its per-seat price per month and per year",
  })
  .refine((p) => p.kind !== "one_time" || (p.oneTimePerSeat ?? 0) > 0 || (p.oneTimeBaseFee ?? 0) > 0, {
    path: ["oneTimePerSeat"],
    message: "a one-time plan needs a price per seat, a flat price, or both (a plan without a price is a free plan)",
  })
  .refine((p) => p.kind !== "recurring" || p.termCount === "", { path: ["termCount"], message: "is only for one-time and free plans (a recurring plan renews per month or year)" })
  .refine((p) => p.kind === "one_time" || (p.updatesMonths === "" && p.updatesRenewal === null), {
    path: ["updatesMonths"],
    message: "an updates period is only for one-time plans (other plans include every update)",
  })
  .refine((p) => p.updatesRenewal === null || p.updatesMonths !== "", { path: ["updatesRenewal"], message: "needs the months of updates it buys" })
  .refine((p) => p.termCount === "" || Number(p.termCount) >= 1, { path: ["termCount"], message: "must be empty (no end date) or at least 1" })
  .refine((p) => p.updatesMonths === "" || Number(p.updatesMonths) >= 1, { path: ["updatesMonths"], message: "must be empty (every update) or at least 1" })
  // The billing engine refuses a plan whose maximum is below its minimum, so such a plan could never be quoted.
  .refine((p) => p.maxSeats === "" || Number(p.maxSeats) >= p.minSeats, { path: ["maxSeats"], message: "must be empty or at least the minimum seats" });

export async function createPlan(fd: FormData): Promise<void> {
  const admin = await requireAdmin("plans:write");
  const p = parse(planSchema, fd, [
    "code",
    "name",
    "perSeatMonthly",
    "perSeatAnnual",
    "baseFeeMonthly",
    "baseFeeAnnual",
    "minSeats",
    "maxSeats",
    "graceDays",
    "kind",
    "oneTimePerSeat",
    "oneTimeBaseFee",
    "setupFee",
    "termCount",
    "termUnit",
    "updatesMonths",
    "updatesRenewal",
  ]);
  // Only the prices of the plan's own kind are kept; the others are stored as 0 so a plan never carries a price it
  // does not charge.
  const recurring = p.kind === "recurring";
  const oneTime = p.kind === "one_time";
  const plan = await prisma.plan.create({
    data: {
      code: p.code,
      name: p.name,
      kind: p.kind,
      perSeatMonthlyPaise: BigInt(recurring ? (p.perSeatMonthly ?? 0) : 0),
      perSeatAnnualPaise: BigInt(recurring ? (p.perSeatAnnual ?? 0) : 0),
      baseFeeMonthlyPaise: BigInt(recurring ? (p.baseFeeMonthly ?? 0) : 0),
      baseFeeAnnualPaise: BigInt(recurring ? (p.baseFeeAnnual ?? 0) : 0),
      oneTimePerSeatPaise: BigInt(oneTime ? (p.oneTimePerSeat ?? 0) : 0),
      oneTimeBaseFeePaise: BigInt(oneTime ? (p.oneTimeBaseFee ?? 0) : 0),
      setupFeePaise: BigInt(p.setupFee ?? 0),
      termCount: recurring || p.termCount === "" ? null : Number(p.termCount),
      termUnit: p.termUnit,
      updatesMonths: oneTime && p.updatesMonths !== "" ? Number(p.updatesMonths) : null,
      updatesRenewalPaise: oneTime && p.updatesRenewal !== null ? BigInt(p.updatesRenewal) : null,
      minSeats: p.minSeats,
      maxSeats: p.maxSeats === "" ? null : Number(p.maxSeats),
      graceDays: p.graceDays,
    },
  });
  await audit(admin.id, "plan.create", { type: "plan", id: plan.id }, { code: p.code, kind: p.kind });
  revalidatePath("/admin/plans");
}

export async function setPlanActive(fd: FormData): Promise<void> {
  const admin = await requireAdmin("plans:write");
  const f = parse(z.object({ planId: id, active: z.enum(["true", "false"]) }), fd, ["planId", "active"]);
  await prisma.plan.update({ where: { id: f.planId }, data: { active: f.active === "true" } });
  await audit(admin.id, "plan.active", { type: "plan", id: f.planId }, { active: f.active });
  revalidatePath("/admin/plans");
}

// ---- Subscriptions ------------------------------------------------------------------------

export async function startSubscription(fd: FormData): Promise<void> {
  const admin = await requireAdmin("billing:write");
  const f = parse(
    z.object({
      firmId: id,
      planId: id,
      seats: intField(1, 100_000),
      interval: z.enum(["month", "year"]),
      startDate: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/),
    }),
    fd,
    ["firmId", "planId", "seats", "interval", "startDate"],
  );
  const plan = await prisma.plan.findUniqueOrThrow({ where: { id: f.planId } });
  if (f.seats < plan.minSeats || (plan.maxSeats !== null && f.seats > plan.maxSeats)) throw new Error("seat count outside the plan's limits");
  // Payments are taken through Razorpay only. A paid plan waits for its first payment (with any setup fee): the
  // licence works, and the term starts, on the payment date. A free plan (or a trial) starts on the start date.
  const pending = plan.kind !== "free";
  if (pending && f.startDate) throw new Error("a paid plan starts on the date of its first payment; leave the start date blank");
  const start = pending ? toIstDate(new Date()) : f.startDate || toIstDate(new Date());
  const anchorDay = parseIstDate(start).day;
  const term = planTerm(plan);
  const end = pending ? null : plan.kind === "recurring" ? nextPeriodEnd(start, f.interval, anchorDay) : term ? termEnd(start, term) : null;
  const updatesUntil = !pending && plan.kind === "one_time" && plan.updatesMonths !== null ? addMonths(start, plan.updatesMonths) : null;
  const sub = await prisma.subscription.create({
    data: {
      firmId: f.firmId,
      planId: f.planId,
      seats: f.seats,
      interval: f.interval,
      status: pending ? "pending" : "active",
      anchorDay,
      currentPeriodStart: istToDbDate(start),
      currentPeriodEnd: end ? istToDbDate(end) : null,
      updatesUntil: updatesUntil ? istToDbDate(updatesUntil) : null,
    },
  });
  await audit(admin.id, "subscription.start", { type: "subscription", id: sub.id }, {
    firmId: f.firmId,
    planId: f.planId,
    kind: plan.kind,
    seats: f.seats,
    interval: f.interval,
    startsWhen: pending ? "payment" : "now",
    start,
    end,
    updatesUntil,
  });
  revalidatePath(`/admin/firms/${f.firmId}`);
}

/** Removes a subscription that is still waiting for its first payment, so it can be started again differently. */
export async function cancelPendingSubscription(fd: FormData): Promise<void> {
  const admin = await requireAdmin("billing:write");
  const f = parse(z.object({ firmId: id }), fd, ["firmId"]);
  const sub = await prisma.subscription.findUniqueOrThrow({ where: { firmId: f.firmId } });
  if (sub.status !== "pending") throw new Error("only a subscription waiting for its first payment can be cancelled this way");
  await prisma.subscription.delete({ where: { id: sub.id } });
  await audit(admin.id, "subscription.pending_cancelled", { type: "firm", id: f.firmId }, { planId: sub.planId, seats: sub.seats });
  revalidatePath(`/admin/firms/${f.firmId}`);
}

/**
 * Moves the firm to a free plan, or changes its seats on one, without payment. The free plan's term (or no end
 * date) starts today. No refund or credit is made for a paid plan left behind.
 */
export async function changeFreePlan(fd: FormData): Promise<void> {
  const admin = await requireAdmin("billing:write");
  const f = parse(z.object({ firmId: id, planId: id, seats: intField(1, 100_000) }), fd, ["firmId", "planId", "seats"]);
  const plan = await prisma.plan.findUniqueOrThrow({ where: { id: f.planId } });
  if (plan.kind !== "free") throw new Error("only a free plan can be applied without payment");
  if (f.seats < plan.minSeats || (plan.maxSeats !== null && f.seats > plan.maxSeats)) throw new Error("seat count outside the plan's limits");
  const sub = await prisma.subscription.findUniqueOrThrow({ where: { firmId: f.firmId } });
  const start = toIstDate(new Date());
  const term = planTerm(plan);
  const end = term ? termEnd(start, term) : null;
  await prisma.subscription.update({
    where: { id: sub.id },
    data: {
      planId: plan.id,
      seats: f.seats,
      status: "active",
      anchorDay: parseIstDate(start).day,
      currentPeriodStart: istToDbDate(start),
      currentPeriodEnd: end ? istToDbDate(end) : null,
      pendingSeats: null,
      updatesUntil: null,
    },
  });
  await audit(admin.id, "subscription.free_plan", { type: "firm", id: f.firmId }, { fromPlanId: sub.planId, planId: plan.id, seats: f.seats, start, end });
  revalidatePath(`/admin/firms/${f.firmId}`);
}

export async function updatePricing(fd: FormData): Promise<void> {
  const admin = await requireAdmin("billing:write");
  const f = parse(
    z.object({
      firmId: id,
      customPerSeatMonthly: optionalRupeesField,
      customPerSeatAnnual: optionalRupeesField,
      customBaseFeeMonthly: optionalRupeesField,
      customBaseFeeAnnual: optionalRupeesField,
      customOneTimePerSeat: optionalRupeesField,
      customOneTimeBaseFee: optionalRupeesField,
      customSetupFee: optionalRupeesField,
      discountType: z.enum(["none", "percent", "fixed"]),
      discountValue: z.string().max(20).optional().default(""),
    }),
    fd,
    [
      "firmId",
      "customPerSeatMonthly",
      "customPerSeatAnnual",
      "customBaseFeeMonthly",
      "customBaseFeeAnnual",
      "customOneTimePerSeat",
      "customOneTimeBaseFee",
      "customSetupFee",
      "discountType",
      "discountValue",
    ],
  );
  let discountPercentBp: number | null = null;
  let discountFixedPaise: bigint | null = null;
  if (f.discountType === "percent") {
    // Percent with up to two decimals -> basis points, without floating point.
    const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(f.discountValue);
    if (!m) throw new Error("percent discount must look like 10 or 12.5");
    discountPercentBp = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
    if (discountPercentBp > 10_000) throw new Error("discount cannot exceed 100%");
  } else if (f.discountType === "fixed") {
    discountFixedPaise = BigInt(rupeesField.parse(f.discountValue));
  }
  const big = (v: number | null) => (v === null ? null : BigInt(v));
  await prisma.subscription.update({
    where: { firmId: f.firmId },
    data: {
      customPerSeatMonthlyPaise: big(f.customPerSeatMonthly),
      customPerSeatAnnualPaise: big(f.customPerSeatAnnual),
      customBaseFeeMonthlyPaise: big(f.customBaseFeeMonthly),
      customBaseFeeAnnualPaise: big(f.customBaseFeeAnnual),
      customOneTimePerSeatPaise: big(f.customOneTimePerSeat),
      customOneTimeBaseFeePaise: big(f.customOneTimeBaseFee),
      customSetupFeePaise: big(f.customSetupFee),
      discountPercentBp,
      discountFixedPaise,
    },
  });
  await audit(admin.id, "subscription.pricing", { type: "firm", id: f.firmId }, {
    customPerSeatMonthly: f.customPerSeatMonthly,
    customPerSeatAnnual: f.customPerSeatAnnual,
    customBaseFeeMonthly: f.customBaseFeeMonthly,
    customBaseFeeAnnual: f.customBaseFeeAnnual,
    customOneTimePerSeat: f.customOneTimePerSeat,
    customOneTimeBaseFee: f.customOneTimeBaseFee,
    customSetupFee: f.customSetupFee,
    discountPercentBp,
    discountFixedPaise: discountFixedPaise === null ? null : Number(discountFixedPaise),
  });
  revalidatePath(`/admin/firms/${f.firmId}`);
}

export async function setSubscriptionStatus(fd: FormData): Promise<void> {
  const admin = await requireAdmin("billing:write");
  const f = parse(z.object({ firmId: id, status: z.enum(["active", "past_due", "suspended", "cancelled"]) }), fd, ["firmId", "status"]);
  const sub = await prisma.subscription.findUniqueOrThrow({ where: { firmId: f.firmId } });
  // A pending subscription has no term yet: making it active here would give a licence without an end date and
  // without payment. It starts with its first payment through Razorpay, or is cancelled.
  if (sub.status === "pending") throw new Error("this subscription waits for its first payment: send the Razorpay payment link, or cancel this start");
  await prisma.subscription.update({ where: { firmId: f.firmId }, data: { status: f.status } });
  await audit(admin.id, "subscription.status", { type: "firm", id: f.firmId }, { status: f.status });
  revalidatePath(`/admin/firms/${f.firmId}`);
}

export async function scheduleSeatDecrease(fd: FormData): Promise<void> {
  const admin = await requireAdmin("billing:write");
  const f = parse(z.object({ firmId: id, seats: intField(1, 100_000) }), fd, ["firmId", "seats"]);
  const sub = await prisma.subscription.findUniqueOrThrow({ where: { firmId: f.firmId } });
  if (f.seats >= sub.seats) throw new Error("use a seat increase order for more seats");
  await prisma.subscription.update({ where: { firmId: f.firmId }, data: { pendingSeats: f.seats } });
  await audit(admin.id, "subscription.seat_decrease_scheduled", { type: "firm", id: f.firmId }, { from: sub.seats, to: f.seats });
  revalidatePath(`/admin/firms/${f.firmId}`);
}

// ---- Orders (Razorpay, TEST MODE) ---------------------------------------------------------

export interface OrderState {
  error?: string;
  payUrl?: string;
  amountPaise?: number;
}

export async function createOrder(_prev: OrderState, fd: FormData): Promise<OrderState> {
  try {
    const admin = await requireAdmin("billing:write");
    const f = parse(
      z.object({
        firmId: id,
        purpose: z.enum(["purchase", "renewal", "seat_increase", "plan_change", "updates_renewal", "setup_fee"]),
        seats: z.string().regex(/^\d{0,6}$/).optional().default(""),
        planId: z.string().max(64).optional().default(""),
        interval: z.enum(["month", "year", ""]).optional().default(""),
      }),
      fd,
      ["firmId", "purpose", "seats", "planId", "interval"],
    );
    const cfg = getAppConfig();
    const rzp = loadRazorpayConfig();
    const firm = await prisma.firm.findUniqueOrThrow({ where: { id: f.firmId }, include: { subscription: { include: { plan: true } } } });
    const sub = firm.subscription;
    if (!sub) return { error: "Firm has no subscription" };
    const today = toIstDate(new Date());
    let quote: Quote;
    if (f.purpose === "plan_change") {
      const newPlan = await prisma.plan.findUniqueOrThrow({ where: { id: f.planId } });
      const { fee } = await setupFeeForNewOrder(prisma, sub, newPlan);
      quote = quotePlanChange(firm, sub, sub.plan, newPlan, Number(f.seats || sub.seats), f.interval || sub.interval, today, cfg.supplierStateCode, fee);
    } else {
      const { fee } = await setupFeeForNewOrder(prisma, sub, sub.plan);
      if (f.purpose === "purchase") quote = quotePurchase(firm, sub, sub.plan, today, cfg.supplierStateCode, fee);
      else if (f.purpose === "renewal") quote = quoteRenewal(firm, sub, sub.plan, today, cfg.supplierStateCode, fee);
      else if (f.purpose === "seat_increase") quote = quoteSeatChange(firm, sub, sub.plan, Number(f.seats), today, cfg.supplierStateCode, fee);
      else if (f.purpose === "updates_renewal") quote = quoteUpdatesRenewal(firm, sub, sub.plan, today, cfg.supplierStateCode, fee);
      else quote = quoteSetupFee(firm, sub, sub.plan, cfg.supplierStateCode, fee);
    }
    if (!quote.intent || !quote.breakdown) return { error: quote.explanation.join(" ") };
    const amountPaise = quote.breakdown.totalPaise;
    if (amountPaise <= 0) return { error: "Nothing to pay: the total is zero." };
    const receipt = `om_${randomBytes(8).toString("hex")}`;
    const order = await createRazorpayOrder(rzp, { amountPaise, receipt, notes: { firm_id: firm.id, purpose: f.purpose } });
    const payToken = randomBytes(32).toString("base64url");
    const payment = await prisma.payment.create({
      data: {
        firmId: firm.id,
        purpose: f.purpose,
        amountPaise: BigInt(amountPaise),
        razorpayOrderId: order.id,
        payTokenHash: sha256Hex(payToken),
        intent: quote.intent as unknown as Prisma.InputJsonValue,
        breakdown: quote.breakdown as unknown as Prisma.InputJsonValue,
        createdById: admin.id,
      },
    });
    await audit(admin.id, "order.create", { type: "payment", id: payment.id }, { firmId: firm.id, purpose: f.purpose, amountPaise, razorpayOrderId: order.id, mode: rzp.mode });
    revalidatePath(`/admin/firms/${firm.id}`);
    return { payUrl: `${cfg.appOrigin ?? ""}/pay/${payToken}`, amountPaise };
  } catch (e) {
    unstable_rethrow(e); // the redirect to /login (no session) must propagate, not become an error string
    return { error: (e as Error).message };
  }
}

// ---- Licence keys and installations -------------------------------------------------------

export interface LicenseKeyState {
  error?: string;
  key?: string;
}

export async function createLicenseKey(_prev: LicenseKeyState, fd: FormData): Promise<LicenseKeyState> {
  try {
    const admin = await requireAdmin("licenses:write");
    const f = parse(z.object({ firmId: id }), fd, ["firmId"]);
    const firm = await prisma.firm.findUniqueOrThrow({ where: { id: f.firmId }, include: { subscription: true } });
    if (!firm.subscription) return { error: "Start a subscription before issuing a licence key" };
    const key = generateLicenseKey();
    const licenseId = generateLicenseId();
    await prisma.licenseKey.create({
      data: { id: licenseId, firmId: firm.id, keyHash: hashLicenseKey(key), last4: licenseKeyLast4(key), createdById: admin.id },
    });
    await audit(admin.id, "license_key.create", { type: "license_key", id: licenseId }, { firmId: firm.id, last4: licenseKeyLast4(key) });
    revalidatePath(`/admin/firms/${firm.id}`);
    // The plaintext key is returned once to this response and never stored.
    return { key };
  } catch (e) {
    unstable_rethrow(e); // the redirect to /login (no session) must propagate, not become an error string
    return { error: (e as Error).message };
  }
}

export interface OfflineLicenseState {
  error?: string;
  token?: string;
  fileName?: string;
  validUntil?: string | null;
}

/**
 * Issues an offline licence file for a server without internet access, bound to the installation ID the firm read
 * out from its app. The token is returned to this response for download and is not shown again (its hash is kept).
 */
export async function issueOfflineLicenseFile(_prev: OfflineLicenseState, fd: FormData): Promise<OfflineLicenseState> {
  try {
    const admin = await requireAdmin("licenses:write");
    const f = parse(z.object({ licenseId: id, installationId: installationIdSchema }), fd, ["licenseId", "installationId"]);
    const r = await issueOfflineLicense(f.licenseId, f.installationId, licensingDeps());
    if (!r.ok) return { error: r.message };
    const lk = await prisma.licenseKey.findUniqueOrThrow({ where: { id: f.licenseId } });
    await audit(admin.id, "license_key.offline_file", { type: "license_key", id: f.licenseId }, { installationId: f.installationId, validUntil: r.validUntil });
    revalidatePath(`/admin/firms/${lk.firmId}`);
    return { token: r.token, fileName: `invoice-parser-licence-${lk.last4}.ipl`, validUntil: r.validUntil };
  } catch (e) {
    unstable_rethrow(e);
    return { error: (e as Error).message };
  }
}

export async function revokeLicenseKey(fd: FormData): Promise<void> {
  const admin = await requireAdmin("licenses:write");
  const f = parse(z.object({ licenseId: id }), fd, ["licenseId"]);
  const lk = await prisma.licenseKey.update({ where: { id: f.licenseId }, data: { status: "revoked", revokedAt: new Date() } });
  await audit(admin.id, "license_key.revoke", { type: "license_key", id: lk.id });
  revalidatePath(`/admin/firms/${lk.firmId}`);
}

export async function unbindInstallation(fd: FormData): Promise<void> {
  const admin = await requireAdmin("licenses:write");
  const f = parse(z.object({ licenseId: id }), fd, ["licenseId"]);
  const lk = await prisma.licenseKey.findUniqueOrThrow({ where: { id: f.licenseId }, include: { installation: true } });
  if (lk.installation) {
    await prisma.installation.update({ where: { id: lk.installation.id }, data: { licenseKeyId: null } });
    await audit(admin.id, "license_key.unbind", { type: "license_key", id: lk.id }, { installationId: lk.installation.installationId });
  }
  revalidatePath(`/admin/firms/${lk.firmId}`);
}

// ---- Notifications ------------------------------------------------------------------------

export async function createNotification(fd: FormData): Promise<void> {
  const admin = await requireAdmin("notifications:write");
  const f = parse(
    z.object({ firmId: z.string().max(64), title: z.string().min(2).max(120), body: z.string().min(2).max(2000), severity: z.enum(["info", "warning", "critical"]) }),
    fd,
    ["firmId", "title", "body", "severity"],
  );
  const n = await prisma.notification.create({ data: { firmId: f.firmId || null, title: f.title, body: f.body, severity: f.severity, createdById: admin.id } });
  await audit(admin.id, "notification.create", { type: "notification", id: n.id }, { firmId: f.firmId || null, severity: f.severity });
  revalidatePath(f.firmId ? `/admin/firms/${f.firmId}` : "/admin");
}

// ---- Releases -----------------------------------------------------------------------------

export async function createRelease(fd: FormData): Promise<void> {
  const admin = await requireAdmin("releases:write");
  const f = parse(
    z.object({
      version: semver,
      channel: z.enum(["stable", "beta"]),
      minSupportedVersion: semver,
      notes: z.string().max(2000),
      artifacts: z.string().max(20_000),
    }),
    fd,
    ["version", "channel", "minSupportedVersion", "notes", "artifacts"],
  );
  let artifactsJson: unknown;
  try {
    artifactsJson = JSON.parse(f.artifacts);
  } catch {
    throw new Error("artifacts must be a JSON array");
  }
  const artifacts = artifactSchema.array().min(1).parse(artifactsJson);
  const hosts = getAppConfig().releaseArtifactHosts;
  for (const a of artifacts) {
    if (!artifactHostAllowed(a.url, hosts)) throw new Error(`artifact URL host is not in RELEASE_ARTIFACT_HOSTS: ${a.url}`);
  }
  const r = await prisma.release.create({
    data: { version: f.version, channel: f.channel, minSupportedVersion: f.minSupportedVersion, notes: f.notes, artifacts, releasedAt: new Date(), createdById: admin.id },
  });
  await audit(admin.id, "release.create", { type: "release", id: r.id }, { version: f.version, channel: f.channel });
  revalidatePath("/admin/releases");
}

export async function rollbackRelease(fd: FormData): Promise<void> {
  const admin = await requireAdmin("releases:write");
  const f = parse(z.object({ releaseId: id }), fd, ["releaseId"]);
  const r = await prisma.release.update({ where: { id: f.releaseId }, data: { rolledBack: true, rolledBackAt: new Date() } });
  await audit(admin.id, "release.rollback", { type: "release", id: r.id }, { version: r.version, channel: r.channel });
  revalidatePath("/admin/releases");
}
