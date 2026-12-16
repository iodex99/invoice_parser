/**
 * Licence activation and refresh business logic (docs/LICENSING_PROTOCOL.md), independent of the
 * database: persistence goes through `LicensingRepo` (Prisma in production, in-memory in tests).
 */
import type { KeyObject } from "node:crypto";
import type { IstDate } from "@invoice-parser/billing-engine";
import { signEnvelope, type JsonValue } from "../envelope";
import { istDateStartRfc3339, rfc3339 } from "../ist";
import { hashLicenseKey, sha256Hex } from "../license-key";
import { compareSemver } from "../releases/semver";
import type { ActivateRequest, RefreshRequest } from "../schemas";

export interface LicenseSubscription {
  status: "pending" | "active" | "past_due" | "suspended" | "cancelled";
  seats: number;
  planCode: string;
  planGraceDays: number | null;
  periodStart: IstDate;
  /** Null: the licence has no end date. */
  periodEnd: IstDate | null;
  /** Null: every update is included. */
  updatesUntil: IstDate | null;
}

/** Agents before this version require valid_until in a licence (docs/LICENSING_PROTOCOL.md). */
export const NO_END_MIN_AGENT = "0.2.0";

export interface LicenseRecord {
  id: string;
  status: "active" | "revoked";
  firm: { id: string; name: string; status: "active" | "suspended" | "closed"; graceDaysOverride: number | null };
  subscription: LicenseSubscription | null;
  /** installation_id currently bound to this licence, if any. */
  boundInstallationId: string | null;
}

export interface IssuedTokenRecord {
  licenseKeyId: string;
  installationId: string;
  reason: "activate" | "refresh" | "offline";
  keyId: string;
  status: "active" | "suspended";
  seats: number;
  issuedAt: Date;
  validFrom: Date;
  validUntil: Date | null;
  tokenSha256: string;
}

export interface LicensingRepo {
  findLicenseByKeyHash(keyHash: string): Promise<LicenseRecord | null>;
  findLicenseById(licenseId: string): Promise<LicenseRecord | null>;
  /**
   * Atomically binds the licence to the installation (creating or re-pointing the installation).
   * Returns "conflict" if the licence is bound to a different installation.
   */
  bindInstallation(licenseId: string, installationId: string, appVersion: string, now: Date): Promise<"ok" | "conflict">;
  /** Records app_version, last-seen time and the reported peak seats for a bound installation. */
  recordRefresh(installationId: string, appVersion: string, seatsInUse: number, now: Date): Promise<void>;
  recordIssuedToken(token: IssuedTokenRecord): Promise<void>;
  /** The current stable release (newest not rolled back), whose min_supported_version refreshes are held to. */
  currentStableRelease(): Promise<{ version: string; minSupportedVersion: string; releasedAt: Date } | null>;
}

export interface LicensingDeps {
  repo: LicensingRepo;
  signingKey: { keyId: string; privateKey: KeyObject };
  now: () => Date;
  defaultGraceDays: number;
}

export type LicensingResult =
  | { status: 200; body: { token: string; server_time: string } }
  | { status: 403 | 404 | 409 | 426; body: { error: string; message: string; min_supported_version?: string } };

export interface LicensePayload {
  [key: string]: JsonValue;
  format: 1;
  key_id: string;
  license_id: string;
  firm_id: string;
  firm_name: string;
  plan: string;
  seats: number;
  installation_id: string | null;
  issued_at: string;
  valid_from: string;
  valid_until: string | null;
  grace_days: number;
  status: "active" | "suspended";
  /** Null: every update is included. */
  updates_until: string | null;
}

export function licenseStatus(rec: LicenseRecord): "active" | "suspended" {
  const sub = rec.subscription;
  const ok =
    rec.status === "active" && rec.firm.status === "active" && sub !== null && (sub.status === "active" || sub.status === "past_due");
  return ok ? "active" : "suspended";
}

export function buildLicensePayload(
  rec: LicenseRecord & { subscription: LicenseSubscription },
  installationId: string | null,
  keyId: string,
  now: Date,
  defaultGraceDays: number,
): LicensePayload {
  const sub = rec.subscription;
  return {
    format: 1,
    key_id: keyId,
    license_id: rec.id,
    firm_id: rec.firm.id,
    firm_name: rec.firm.name,
    plan: sub.planCode,
    seats: Math.max(1, sub.seats),
    installation_id: installationId,
    issued_at: rfc3339(now),
    valid_from: istDateStartRfc3339(sub.periodStart),
    valid_until: sub.periodEnd ? istDateStartRfc3339(sub.periodEnd) : null,
    grace_days: rec.firm.graceDaysOverride ?? sub.planGraceDays ?? defaultGraceDays,
    status: licenseStatus(rec),
    updates_until: sub.updatesUntil ? istDateStartRfc3339(sub.updatesUntil) : null,
  };
}

async function issue(
  rec: LicenseRecord & { subscription: LicenseSubscription },
  installationId: string,
  reason: "activate" | "refresh" | "offline",
  deps: LicensingDeps,
  now: Date,
): Promise<LicensingResult> {
  const payload = buildLicensePayload(rec, installationId, deps.signingKey.keyId, now, deps.defaultGraceDays);
  const token = signEnvelope("IPL1", payload, deps.signingKey.privateKey);
  await deps.repo.recordIssuedToken({
    licenseKeyId: rec.id,
    installationId,
    reason,
    keyId: deps.signingKey.keyId,
    status: payload.status,
    seats: payload.seats,
    issuedAt: now,
    validFrom: new Date(payload.valid_from),
    validUntil: payload.valid_until ? new Date(payload.valid_until) : null,
    tokenSha256: sha256Hex(token),
  });
  return { status: 200, body: { token, server_time: rfc3339(now) } };
}

function hasSubscription(rec: LicenseRecord): rec is LicenseRecord & { subscription: LicenseSubscription } {
  return rec.subscription !== null;
}

const awaitingPayment: LicensingResult = {
  status: 403,
  body: { error: "awaiting_payment", message: "This firm's plan starts when its first payment is received; contact Off Manual" },
};

/** A licence without an end date cannot be read by agents before NO_END_MIN_AGENT. */
function tooOld(sub: LicenseSubscription, appVersion: string): LicensingResult | null {
  if (sub.periodEnd !== null || compareSemver(appVersion, NO_END_MIN_AGENT) >= 0) return null;
  return {
    status: 426,
    body: { error: "agent_too_old", message: `This licence has no end date and needs Invoice Parser ${NO_END_MIN_AGENT} or later; install the update first` },
  };
}

/**
 * Refuses a refresh from an installation older than the current release's min_supported_version, but only when the
 * firm's licence includes that release: a firm whose updates period ended is never required to install an update.
 */
async function updateRequired(sub: LicenseSubscription, appVersion: string, deps: LicensingDeps): Promise<LicensingResult | null> {
  const rel = await deps.repo.currentStableRelease();
  if (!rel || compareSemver(appVersion, rel.minSupportedVersion) >= 0) return null;
  if (sub.updatesUntil && rel.releasedAt.getTime() >= new Date(istDateStartRfc3339(sub.updatesUntil)).getTime()) return null;
  return {
    status: 426,
    body: {
      error: "update_required",
      message: `This installation must be updated to ${rel.minSupportedVersion} or later before its licence is refreshed; install the update from the app`,
      min_supported_version: rel.minSupportedVersion,
    },
  };
}

/** POST /api/v1/licenses/activate */
export async function activateLicense(req: ActivateRequest, deps: LicensingDeps): Promise<LicensingResult> {
  const now = deps.now();
  const rec = await deps.repo.findLicenseByKeyHash(hashLicenseKey(req.license_key));
  if (!rec || rec.status !== "active") {
    return { status: 404, body: { error: "unknown_key", message: "Licence key not recognised" } };
  }
  if (!hasSubscription(rec)) {
    return { status: 403, body: { error: "no_subscription", message: "This licence has no subscription yet; contact Off Manual" } };
  }
  if (rec.subscription.status === "pending") return awaitingPayment;
  const old = tooOld(rec.subscription, req.app_version);
  if (old) return old;
  if (rec.boundInstallationId !== null && rec.boundInstallationId !== req.installation_id) {
    return { status: 409, body: { error: "already_bound", message: "Key is bound to another installation; transfer it from the portal" } };
  }
  const bound = await deps.repo.bindInstallation(rec.id, req.installation_id, req.app_version, now);
  if (bound === "conflict") {
    return { status: 409, body: { error: "already_bound", message: "Key is bound to another installation; transfer it from the portal" } };
  }
  return issue({ ...rec, boundInstallationId: req.installation_id }, req.installation_id, "activate", deps, now);
}

/** POST /api/v1/licenses/refresh */
export async function refreshLicense(req: RefreshRequest, deps: LicensingDeps): Promise<LicensingResult> {
  const now = deps.now();
  const rec = await deps.repo.findLicenseById(req.license_id);
  if (!rec) return { status: 404, body: { error: "unknown_license", message: "Licence not recognised" } };
  if (rec.boundInstallationId !== req.installation_id) {
    return { status: 409, body: { error: "installation_mismatch", message: "Licence is not bound to this installation" } };
  }
  await deps.repo.recordRefresh(req.installation_id, req.app_version, req.seats_in_use, now);
  if (!hasSubscription(rec)) {
    return { status: 403, body: { error: "no_subscription", message: "This licence has no subscription; contact Off Manual" } };
  }
  const old = tooOld(rec.subscription, req.app_version);
  if (old) return old;
  const required = await updateRequired(rec.subscription, req.app_version, deps);
  if (required) return required;
  // A revoked key, suspended firm or lapsed subscription is reissued as status "suspended"; so is a subscription
  // that went back to waiting for a payment.
  return issue(rec, req.installation_id, "refresh", deps, now);
}

export type OfflineLicenseResult = { ok: true; token: string; validUntil: string | null } | { ok: false; message: string };

/**
 * An offline licence file for a server without internet access: the same token an online activation would get,
 * bound to the installation ID the firm read out. Binds the key to that installation, like an activation.
 */
export async function issueOfflineLicense(licenseId: string, installationId: string, deps: LicensingDeps): Promise<OfflineLicenseResult> {
  const now = deps.now();
  const rec = await deps.repo.findLicenseById(licenseId);
  if (!rec || rec.status !== "active") return { ok: false, message: "The licence key is not active." };
  if (!hasSubscription(rec)) return { ok: false, message: "The firm has no subscription yet." };
  if (rec.subscription.status === "pending") return { ok: false, message: "The firm's plan starts when its first payment is received." };
  if (rec.boundInstallationId !== null && rec.boundInstallationId !== installationId) {
    return { ok: false, message: "The key is bound to another installation: unbind it first if the firm moved to a new server." };
  }
  const bound = await deps.repo.bindInstallation(rec.id, installationId, "not reported", now);
  if (bound === "conflict") return { ok: false, message: "The key is bound to another installation: unbind it first if the firm moved to a new server." };
  const r = await issue({ ...rec, boundInstallationId: installationId }, installationId, "offline", deps, now);
  if (r.status !== 200) return { ok: false, message: r.body.message };
  const sub = rec.subscription;
  return { ok: true, token: r.body.token, validUntil: sub.periodEnd ? istDateStartRfc3339(sub.periodEnd) : null };
}
