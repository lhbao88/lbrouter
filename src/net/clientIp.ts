import type { Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { trustProxy } from "../config.js";

/**
 * The client's IP, for rate limiting, referral de-duplication, and the usage log.
 *
 * It comes from `X-Forwarded-For`/`X-Real-IP` **only when TRUST_PROXY is on** — a
 * reverse proxy you run appends the true address. Left off (the default, and
 * correct whenever the port is reachable directly), a client could set them to
 * anything, so the address is taken from the socket instead. Getting this wrong is
 * not cosmetic: the referral check de-duplicates on IP, the rate limiter keys on
 * it, and the usage log now records it for abuse investigation — a forged value
 * would poison all three.
 *
 * Which hop to read matters. A proxy *appends* to X-Forwarded-For, so with a
 * single proxy directly in front (the documented deployment — OpenLiteSpeed, or
 * any one reverse proxy), the **right-most** entry is the address that proxy
 * recorded. Everything to its left came in with the request and can be forged:
 * a client sending `X-Forwarded-For: 1.2.3.4` reaches us as
 * `1.2.3.4, <real-ip>`, and reading the left-most would hand it 1.2.3.4. So we
 * take the last entry, and fall back to X-Real-IP (which the proxy overwrites).
 *
 * Returns null when nothing can be derived (a test harness with no socket), and
 * every caller then simply skips.
 */
export function clientIp(c: Context): string | null {
  if (trustProxy()) {
    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
      const nearest = hops[hops.length - 1];
      if (nearest) return nearest;
    }
    const real = c.req.header("x-real-ip");
    if (real?.trim()) return real.trim();
  }

  // The real peer address, straight off the accepted socket. Absent under
  // `app.request(...)` (tests) and any adapter without a Node request.
  try {
    const address = getConnInfo(c).remote.address;
    return address ?? null;
  } catch {
    return null;
  }
}