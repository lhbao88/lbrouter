import type { Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { trustProxy } from "../config.js";
import { isCloudflareIp, normaliseIp } from "./cloudflareRanges.js";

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
export function clientIp(c: Context, peerOverride?: string | null): string | null {
  // `peerOverride` is test-only: a unit test has no socket, so it passes the
  // peer address the real adapter would have supplied. Production callers omit
  // it and `socketAddress` reads `getConnInfo`.
  const peer = peerOverride !== undefined ? normaliseIp(peerOverride) : socketAddress(c);

  if (trustProxy()) {
    /**
     * Cloudflare first, but only when the socket peer really is Cloudflare.
     *
     * Cloudflare always appends its edge to `X-Forwarded-For` even in "DNS
     * only" mode, so the nearest hop there is a Cloudflare address — and that
     * address rotates between edges (Tokyo, Hong Kong, Dhaka …) on every
     * request. Reading it made one person look like a dozen different IPs.
     * `CF-Connecting-IP` carries the address Cloudflare actually saw.
     *
     * The peer check is what makes this safe: a request that did not come
     * through Cloudflare's edge is free to send any `CF-Connecting-IP` it
     * likes, so the header is honoured only when the socket itself is a
     * Cloudflare address. Direct-to-origin traffic keeps the normal rules.
     */
    if (isCloudflareIp(peer)) {
      const cf = normaliseIp(c.req.header("cf-connecting-ip"));
      if (cf) return cf;
    }

    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
      /**
       * Skip trailing Cloudflare hops.
       *
       * With our own single proxy the last hop is the client. But a Cloudflare
       * edge in front of that proxy appends itself too, so the last hop is
       * Cloudflare and the client is the one before it. Walking back past the
       * Cloudflare addresses recovers the real client while still letting a
       * spoofed left-hand entry be ignored — the first non-Cloudflare hop from
       * the right is the nearest address that a trusted party recorded.
       */
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!isCloudflareIp(hops[i])) return normaliseIp(hops[i]) ?? hops[i];
      }
      // Every hop is Cloudflare: fall through to X-Real-IP / the socket.
    }

    const real = normaliseIp(c.req.header("x-real-ip"));
    if (real) return real;
  }

  return peer;
}

/**
 * The peer address off the accepted socket, or null.
 *
 * Absent under `app.request(...)` (tests) and any adapter without a Node
 * request, which is why every caller treats null as "no IP available" rather
 * than an error.
 */
function socketAddress(c: Context): string | null {
  try {
    return normaliseIp(getConnInfo(c).remote.address);
  } catch {
    return null;
  }
}