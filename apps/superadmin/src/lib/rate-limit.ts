/**
 * In-memory token-bucket rate limiter keyed by client IP.
 *
 * SINGLE-INSTANCE ONLY: buckets live in this process's memory. When the control plane runs on more
 * than one instance, replace this with a shared store (e.g. Redis) or rate-limit at the proxy.
 */

export interface BucketOptions {
  /** Maximum burst size. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSecond: number;
}

interface Bucket {
  tokens: number;
  updatedMs: number;
}

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly opts: BucketOptions,
    private readonly maxKeys = 50_000,
  ) {}

  /** Takes one token for `key`. Returns 0 if allowed, otherwise the seconds to wait. */
  take(key: string, nowMs: number = Date.now()): number {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.sweep(nowMs);
      b = { tokens: this.opts.capacity, updatedMs: nowMs };
      this.buckets.set(key, b);
    } else {
      const elapsed = Math.max(0, nowMs - b.updatedMs) / 1000;
      b.tokens = Math.min(this.opts.capacity, b.tokens + elapsed * this.opts.refillPerSecond);
      b.updatedMs = nowMs;
    }
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) / this.opts.refillPerSecond);
  }

  /** Drops buckets that have refilled completely (they carry no state). */
  private sweep(nowMs: number): void {
    for (const [k, b] of this.buckets) {
      const elapsed = (nowMs - b.updatedMs) / 1000;
      if (b.tokens + elapsed * this.opts.refillPerSecond >= this.opts.capacity) this.buckets.delete(k);
    }
    if (this.buckets.size >= this.maxKeys) this.buckets.clear();
  }
}

/**
 * Client IP for rate limiting. Behind a reverse proxy (TRUST_PROXY=true) the proxy must set
 * X-Real-IP or append to X-Forwarded-For; we take X-Real-IP, else the LAST X-Forwarded-For entry
 * (the one our proxy added; earlier entries are client-controlled). Without a trusted proxy all
 * clients share one bucket.
 */
export function clientIp(headers: Headers, trustProxy: boolean): string {
  if (!trustProxy) return "direct";
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last) return last;
  }
  return "unknown";
}

export const limiters = {
  activate: new TokenBucketLimiter({ capacity: 5, refillPerSecond: 5 / 60 }),
  refresh: new TokenBucketLimiter({ capacity: 30, refillPerSecond: 30 / 60 }),
  manifest: new TokenBucketLimiter({ capacity: 60, refillPerSecond: 1 }),
  login: new TokenBucketLimiter({ capacity: 10, refillPerSecond: 10 / 300 }),
  checkout: new TokenBucketLimiter({ capacity: 20, refillPerSecond: 20 / 60 }),
};
