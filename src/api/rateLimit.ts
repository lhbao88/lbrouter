/**
 * Re-export of the shared limiter so existing importers (portal.ts, and the
 * verify scripts) keep their path. The implementation lives in `net/rateLimiter`
 * because the `/v1` per-key RPM cap in the store uses it too, and the store must
 * not depend on the HTTP layer.
 */
export { RateLimiter, rateLimitEnabled } from "../net/rateLimiter.js";
export type { RateLimitResult, RateLimitOptions } from "../net/rateLimiter.js";
