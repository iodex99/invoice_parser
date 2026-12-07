import { getAppConfig } from "./config";
import { apiError } from "./http";
import { clientIp, type TokenBucketLimiter } from "./rate-limit";

/** Returns a 429 response if the client is over its rate limit, else null. */
export function rateLimited(req: Request, limiter: TokenBucketLimiter): Response | null {
  const wait = limiter.take(clientIp(req.headers, getAppConfig().trustProxy));
  return wait > 0 ? apiError(429, "rate_limited", undefined, { "Retry-After": String(wait) }) : null;
}
