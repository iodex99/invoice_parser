/**
 * Runtime configuration from environment variables. See .env.example for documentation.
 * Nothing here has a secret default; secrets come only from the environment / secret store.
 */
import type { KeyObject } from "node:crypto";
import { isValidGstin, isValidStateCode } from "@invoice-parser/billing-engine";
import { privateKeyFromBase64 } from "./envelope";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new ConfigError(`${name} is not set`);
  return v;
}

function intVar(env: Env, name: string, fallback: number, min = 0): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) throw new ConfigError(`${name} must be an integer >= ${min}`);
  return n;
}

// ---- Signing keys -------------------------------------------------------------------------

export interface SigningKey {
  keyId: string;
  privateKey: KeyObject;
}

const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** Env var holding the private key for a key id: LICENSE_SIGNING_KEY_<KEYID upper-cased, '-' -> '_'>. */
export function signingKeyEnvName(keyId: string): string {
  return `LICENSE_SIGNING_KEY_${keyId.toUpperCase().replace(/-/g, "_")}`;
}

/**
 * The active Ed25519 signing key, used for both licences (IPL1) and release manifests (IPM1).
 * LICENSE_SIGNING_KEY_ID names the key; LICENSE_SIGNING_KEY_<KEYID> holds base64 of the raw
 * 32-byte seed (or a 48-byte PKCS#8 DER key).
 */
export function loadSigningKey(env: Env = process.env): SigningKey {
  const keyId = required(env, "LICENSE_SIGNING_KEY_ID");
  if (!KEY_ID_RE.test(keyId)) throw new ConfigError("LICENSE_SIGNING_KEY_ID must match [A-Za-z0-9_-]{1,32}");
  const name = signingKeyEnvName(keyId);
  const material = required(env, name);
  try {
    return { keyId, privateKey: privateKeyFromBase64(material) };
  } catch (e) {
    throw new ConfigError(`${name}: ${(e as Error).message}`);
  }
}

let cachedKey: SigningKey | null = null;
export function getSigningKey(): SigningKey {
  cachedKey ??= loadSigningKey();
  return cachedKey;
}

// ---- Razorpay -----------------------------------------------------------------------------

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  mode: "test" | "live";
}

/**
 * Razorpay credentials. TEST MODE ONLY: a live key (rzp_live_...) is refused unless
 * ALLOW_LIVE_PAYMENTS=true, which must never be set without the business owner's written
 * authorisation.
 */
export function loadRazorpayConfig(env: Env = process.env): RazorpayConfig {
  const keyId = required(env, "RAZORPAY_KEY_ID");
  const keySecret = required(env, "RAZORPAY_KEY_SECRET");
  const webhookSecret = required(env, "RAZORPAY_WEBHOOK_SECRET");
  assertPaymentMode(env);
  if (!keyId.startsWith("rzp_test_") && !keyId.startsWith("rzp_live_")) {
    throw new ConfigError("RAZORPAY_KEY_ID must start with rzp_test_ (or rzp_live_ when explicitly authorised)");
  }
  return { keyId, keySecret, webhookSecret, mode: keyId.startsWith("rzp_live_") ? "live" : "test" };
}

/** Throws if a live Razorpay key is configured without ALLOW_LIVE_PAYMENTS=true. */
export function assertPaymentMode(env: Env = process.env): void {
  const keyId = env.RAZORPAY_KEY_ID?.trim() ?? "";
  if (keyId.startsWith("rzp_live_") && env.ALLOW_LIVE_PAYMENTS !== "true") {
    throw new ConfigError(
      "Refusing to start: a LIVE Razorpay key (rzp_live_) is configured. This build is for TEST MODE only. " +
        "Set ALLOW_LIVE_PAYMENTS=true only with the business owner's written authorisation.",
    );
  }
}

// ---- General ------------------------------------------------------------------------------

export interface AppConfig {
  appOrigin: string | null;
  trustProxy: boolean;
  supplierStateCode: string;
  supplierName: string;
  supplierGstin: string | null;
  supplierAddress: string | null;
  invoicePrefix: string;
  defaultGraceDays: number;
  sessionTtlHours: number;
  releaseArtifactHosts: string[];
}

export function loadAppConfig(env: Env = process.env): AppConfig {
  const supplierStateCode = env.SUPPLIER_STATE_CODE?.trim() || "27";
  if (!isValidStateCode(supplierStateCode)) throw new ConfigError("SUPPLIER_STATE_CODE is not a valid GST state code");
  const invoicePrefix = env.INVOICE_PREFIX?.trim() || "OM";
  if (!/^[A-Z0-9]{1,4}$/.test(invoicePrefix)) throw new ConfigError("INVOICE_PREFIX must be 1-4 characters A-Z/0-9");
  // The supplier GSTIN is printed on every tax invoice: a typo would be on all of them.
  const supplierGstin = env.SUPPLIER_GSTIN?.trim().toUpperCase() || null;
  if (supplierGstin && !isValidGstin(supplierGstin)) throw new ConfigError("SUPPLIER_GSTIN is not a valid GSTIN (check the characters and the check digit)");
  if (supplierGstin && supplierGstin.slice(0, 2) !== supplierStateCode) {
    throw new ConfigError(`SUPPLIER_GSTIN is registered in state ${supplierGstin.slice(0, 2)}, but SUPPLIER_STATE_CODE is ${supplierStateCode}`);
  }
  const appOrigin = env.APP_ORIGIN?.trim() || null;
  if (appOrigin && !/^https?:\/\/[^/]+$/.test(appOrigin)) throw new ConfigError("APP_ORIGIN must be an origin like https://admin.example.com");
  return {
    appOrigin,
    trustProxy: env.TRUST_PROXY === "true",
    supplierStateCode,
    supplierName: env.SUPPLIER_NAME?.trim() || "Off Manual",
    supplierGstin,
    supplierAddress: env.SUPPLIER_ADDRESS?.trim() || null,
    invoicePrefix,
    defaultGraceDays: intVar(env, "DEFAULT_GRACE_DAYS", 15),
    sessionTtlHours: intVar(env, "SESSION_TTL_HOURS", 8, 1),
    releaseArtifactHosts: (env.RELEASE_ARTIFACT_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  };
}

let cachedApp: AppConfig | null = null;
export function getAppConfig(): AppConfig {
  cachedApp ??= loadAppConfig();
  return cachedApp;
}

/** Called once at server start (src/instrumentation.ts). Throws to abort start-up. */
export function assertStartupConfig(env: Env = process.env): void {
  assertPaymentMode(env);
  loadAppConfig(env);
  if (env.LICENSE_SIGNING_KEY_ID) loadSigningKey(env);
  const totpKey = env.TOTP_ENCRYPTION_KEY;
  if (totpKey && Buffer.from(totpKey, "base64").length !== 32) {
    throw new ConfigError("TOTP_ENCRYPTION_KEY must be base64 of 32 random bytes");
  }
}
