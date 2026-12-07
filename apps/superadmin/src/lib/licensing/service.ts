/**
 * Licence activation and refresh business logic (docs/LICENSING_PROTOCOL.md), independent of the
 * database: persistence goes through `LicensingRepo` (Prisma in production, in-memory in tests).
 */
import type { KeyObject } from "node:crypto";
import type { IstDate } from "@invoice-parser/billing-engine";
import { signEnvelope, type JsonValue } from "../envelope";
import { istDateStartRfc3339, rfc3339 } from "../ist";
import { hashLicenseKey, sha256Hex } from "../license-key";
import type { ActivateRequest, RefreshRequest } from "../schemas";

export interface LicenseSubscription {
  status: "active" | "past_due" | "suspended" | "cancelled";
  seats: number;
  planCode: string;
  planGraceDays: number | null;
  periodStart: IstDate;
  periodEnd: IstDate;
}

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
  reason: "activate" | "refresh";
  keyId: string;
  status: "active" | "suspended";
  seats: number;
  issuedAt: Date;
  validFrom: Date;
  validUntil: Date;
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
}

export interface LicensingDeps {
  repo: LicensingRepo;
  signingKey: { keyId: string; privateKey: KeyObject };
  now: () => Date;
  defaultGraceDays: number;
}

export type LicensingResult =
  | { status: 200; body: { token: string; server_time: string } }
  | { status: 403 | 404 | 409; body: { error: string; message: string } };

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
  valid_until: string;
  grace_days: number;
  status: "active" | "suspended";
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
    valid_until: istDateStartRfc3339(sub.periodEnd),
    grace_days: rec.firm.graceDaysOverride ?? sub.planGraceDays ?? defaultGraceDays,
    status: licenseStatus(rec),
  };
}

async function issue(
  rec: LicenseRecord & { subscription: LicenseSubscription },
  installationId: string,
  reason: "activate" | "refresh",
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
    validUntil: new Date(payload.valid_until),
    tokenSha256: sha256Hex(token),
  });
  return { status: 200, body: { token, server_time: rfc3339(now) } };
}

function hasSubscription(rec: LicenseRecord): rec is LicenseRecord & { subscription: LicenseSubscription } {
  return rec.subscription !== null;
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
  // A revoked key, suspended firm or lapsed subscription is reissued as status "suspended".
  return issue(rec, req.installation_id, "refresh", deps, now);
}
