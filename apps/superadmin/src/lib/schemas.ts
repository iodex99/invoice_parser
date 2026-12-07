/**
 * Allow-listed request schemas for the public API (docs/LICENSING_PROTOCOL.md). Every object is
 * `.strict()`: an unknown field is a 400, so installations cannot send more than the protocol allows.
 */
import { z } from "zod";
import { LICENSE_KEY_RE } from "./license-key";

export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export const semver = z.string().max(64).regex(SEMVER_RE, "must be a semantic version");
export const installationId = z.string().regex(/^inst_[A-Za-z0-9_-]{1,128}$/, "must look like inst_...");
export const licenseId = z.string().regex(/^lic_[a-z0-9]{1,64}$/, "must look like lic_...");

export const activateRequestSchema = z
  .object({
    license_key: z.string().regex(LICENSE_KEY_RE, "must be XXXX-XXXX-XXXX-XXXX"),
    installation_id: installationId,
    app_version: semver,
  })
  .strict();
export type ActivateRequest = z.infer<typeof activateRequestSchema>;

export const refreshRequestSchema = z
  .object({
    license_id: licenseId,
    installation_id: installationId,
    app_version: semver,
    seats_in_use: z.number().int().min(0).max(100_000),
  })
  .strict();
export type RefreshRequest = z.infer<typeof refreshRequestSchema>;

export const manifestQuerySchema = z
  .object({
    channel: z.enum(["stable", "beta"]),
    current: semver.optional(),
  })
  .strict();
export type ManifestQuery = z.infer<typeof manifestQuerySchema>;

export const artifactSchema = z
  .object({
    name: z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/),
    url: z.string().url().max(2000).startsWith("https://"),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type Artifact = z.infer<typeof artifactSchema>;

/** Razorpay Checkout success callback, posted by our own /pay page. */
export const checkoutVerifySchema = z
  .object({
    pay_token: z.string().regex(/^[A-Za-z0-9_-]{20,100}$/),
    razorpay_order_id: z.string().regex(/^order_[A-Za-z0-9]{1,40}$/),
    razorpay_payment_id: z.string().regex(/^pay_[A-Za-z0-9]{1,40}$/),
    razorpay_signature: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
