/**
 * Regressions for how the client IP is derived — specifically the Cloudflare
 * cases, which are the ones that are easy to get wrong and impossible to see
 * from a plain HTTP test (there is no socket peer under `app.request`).
 *
 * `clientIp()` takes a Hono `Context`, so each case here builds the smallest
 * context it needs: the headers via a real request, and the "socket peer" via a
 * stubbed `getConnInfo`. Node's `getConnInfo` is module-level, so the stub is
 * installed on the module cache before `clientIp` is imported.
 */
import { isCloudflareIp, normaliseIp } from "../src/net/cloudflareRanges.js";

let pass = 0;
let fail = 0;
function check(label: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

// ── Range classification ─────────────────────────────────────────────────────

check("a Cloudflare edge address is recognised", isCloudflareIp("172.70.49.61"));
check("the Hong Kong edge from the report is recognised", isCloudflareIp("162.159.98.181"));
check("the Dhaka edge from the report is recognised", isCloudflareIp("172.69.78.168"));
check(
  "a residential address is not Cloudflare",
  !isCloudflareIp("88.230.236.58"),
  "Turk Telekom — a real user in the report"
);
check("a Cloudflare IPv6 range is recognised", isCloudflareIp("2606:4700::6810:1"));
check("a port suffix is tolerated", isCloudflareIp("172.70.49.61:443"));
check("an IPv4-mapped IPv6 form is unwrapped", isCloudflareIp("::ffff:172.70.49.61"));
check("null is not Cloudflare", !isCloudflareIp(null));
check("a hostname is not Cloudflare", !isCloudflareIp("edge.example.com"));

check("normaliseIp strips a port", normaliseIp("1.2.3.4:8080") === "1.2.3.4");
check("normaliseIp unwraps a mapped address", normaliseIp("::ffff:1.2.3.4") === "1.2.3.4");
check("normaliseIp keeps a plain address", normaliseIp("203.0.113.9") === "203.0.113.9");
check("normaliseIp rejects junk", normaliseIp("not-an-ip") === null);
check("normaliseIp rejects an out-of-range octet", normaliseIp("999.1.1.1") === null);

// ── The context path ─────────────────────────────────────────────────────────
//
// `clientIp` takes an optional peer override precisely so this can be tested
// without a socket: under `app.request`/tsx there is no real peer address, so a
// unit test passes the one the adapter would have supplied.

process.env.TRUST_PROXY = "1";
const { clientIp } = await import("../src/net/clientIp.js");

/** A minimal Hono-ish context: what `clientIp` reads is `req.header`. */
function ctx(headers: Record<string, string>) {
  return { req: { header: (name: string) => headers[name.toLowerCase()] } } as any;
}

// A real Cloudflare edge in front, DNS-only or proxied: the nearest XFF hop is
// Cloudflare, but CF-Connecting-IP carries the user.
check(
  "behind a Cloudflare edge, CF-Connecting-IP wins over the rotating edge hop",
  clientIp(
    ctx({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7, 172.70.49.61" }),
    "172.70.49.61"
  ) === "203.0.113.7",
  String(clientIp(ctx({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7, 172.70.49.61" }), "172.70.49.61"))
);

// A hostile client not behind Cloudflare cannot forge its way in: the peer is
// not a Cloudflare address, so CF-Connecting-IP is ignored and the real XFF
// hop is used instead.
check(
  "CF-Connecting-IP is ignored when the peer is not Cloudflare",
  clientIp(
    ctx({ "cf-connecting-ip": "6.6.6.6", "x-forwarded-for": "203.0.113.8, 198.51.100.50" }),
    "198.51.100.50"
  ) === "198.51.100.50",
  String(clientIp(ctx({ "cf-connecting-ip": "6.6.6.6", "x-forwarded-for": "203.0.113.8, 198.51.100.50" }), "198.51.100.50"))
);

// Our own proxy in front of a Cloudflare edge: the last two hops are both
// Cloudflare, so walking back past them recovers the client.
check(
  "trailing Cloudflare hops are skipped to reach the client",
  clientIp(ctx({ "x-forwarded-for": "203.0.113.9, 172.70.49.61, 172.71.210.134" }), "203.0.113.1") ===
    "203.0.113.9",
  String(clientIp(ctx({ "x-forwarded-for": "203.0.113.9, 172.70.49.61, 172.71.210.134" }), "203.0.113.1"))
);

// No Cloudflare, one trusted proxy: unchanged behaviour.
check(
  "a plain single proxy still reads the nearest hop",
  clientIp(ctx({ "x-forwarded-for": "203.0.113.9, 198.51.100.50" }), "198.51.100.50") === "198.51.100.50"
);

// Nothing forwarded: the peer itself.
check(
  "with no headers the peer is used",
  clientIp(ctx({}), "198.51.100.60") === "198.51.100.60"
);

// TRUST_PROXY off: forwarded headers are ignored entirely.
process.env.TRUST_PROXY = "";
check(
  "with TRUST_PROXY off a forwarded header is ignored",
  clientIp(ctx({ "cf-connecting-ip": "6.6.6.6", "x-forwarded-for": "203.0.113.9" }), "198.51.100.61") ===
    "198.51.100.61"
);

process.env.TRUST_PROXY = "1";

console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exit(fail === 0 ? 0 : 1);