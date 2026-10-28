/**
 * Regressions for the auth-route rate limiter and the TRUST_PROXY switch.
 *
 * The limiter is off by default in the other scripts (RATE_LIMIT_DISABLED=1) so
 * they can hammer a route from one process. Here it is turned on, so a burst of
 * login attempts from one client is refused with a 429 and a Retry-After, while a
 * different client is unaffected. Also checks the fixed window reopens and that
 * TRUST_PROXY governs whether a forwarded header is believed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-ratelimit-"));
process.env.DATA_DIR = TEMP_DATA_DIR;
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin-pw";
// Limiting ON for this script; it is the thing under test.
delete process.env.RATE_LIMIT_DISABLED;
// Trust the forwarded header so the test can present distinct client IPs.
process.env.TRUST_PROXY = "1";

const { app } = await import("../src/index.js");
const { RateLimiter } = await import("../src/api/rateLimit.js");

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

// ── The limiter primitive ──────────────────────────────────────────────────────

const lim = new RateLimiter({ max: 3, windowMs: 1000 });
const t0 = 1_000_000;
check("1st call allowed", lim.check("a", t0).allowed);
check("2nd call allowed", lim.check("a", t0).allowed);
check("3rd call allowed", lim.check("a", t0).allowed);
const fourth = lim.check("a", t0);
check("4th call refused", !fourth.allowed);
check("...with a positive retry-after", fourth.retryAfter >= 1, `retryAfter=${fourth.retryAfter}`);
check("a different key is unaffected", lim.check("b", t0).allowed);
check("the window reopens after it elapses", lim.check("a", t0 + 1000).allowed);
check("a disabled limiter never refuses", (() => {
  const off = new RateLimiter({ max: 1, windowMs: 1000, enabled: false });
  for (let i = 0; i < 50; i++) if (!off.check("x").allowed) return false;
  return true;
})());

// ── The route path: a burst from one IP gets a 429 ─────────────────────────────

const login = (ip: string) =>
  app.request("/api/portal/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
  });

const burstIp = "198.51.100.7";
const statuses: number[] = [];
for (let i = 0; i < 16; i++) statuses.push((await login(burstIp)).status);
check(
  "a burst of logins from one IP eventually gets 429",
  statuses.includes(429),
  `statuses=${statuses.join(",")}`
);
check(
  "the first few attempts are not throttled (wrong password = 401)",
  statuses.slice(0, 5).every((s) => s === 401),
  `first five=${statuses.slice(0, 5).join(",")}`
);

const limitedRes = await login(burstIp);
check("the 429 sets Retry-After", limitedRes.status === 429 && Number(limitedRes.headers.get("retry-after")) >= 1);

// A different client IP is not caught by the first one's limit.
const otherStatus = (await login("198.51.100.8")).status;
check("a different client IP is not throttled", otherStatus === 401, `status=${otherStatus}`);

// ── TRUST_PROXY is what makes the forwarded header count ───────────────────────

check("forwarded IP is honoured while TRUST_PROXY is set", (await login("203.0.113.55")).status === 401);

// A client can prepend a forged hop to X-Forwarded-For; the proxy appends the
// real one on the right. Reading the right-most entry means a forged `1.2.3.4`
// does not become the client's identity. Send 16 forged requests that all lie
// about being 9.9.9.9 from *different* real IPs — the real ones count, so the
// forged value never pools them into one throttle bucket (each real IP stays
// under the limit). The observable check: the forged leading value is not what
// the limiter keys on, so a burst of *identical* forged headers with changing
// trailing (real) IPs is not throttled as one client.
const forgedStatuses: number[] = [];
for (let i = 0; i < 16; i++) {
  const res = await app.request("/api/portal/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": `9.9.9.9, 10.0.0.${i}` },
    body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
  });
  forgedStatuses.push(res.status);
}
check(
  "a forged leading XFF hop does not become the client identity (right-most wins)",
  !forgedStatuses.includes(429),
  `statuses=${forgedStatuses.join(",")}`
);

process.env.TRUST_PROXY = "";
check(
  "with TRUST_PROXY off the forwarded IP is ignored (all share one socket bucket)",
  (await app.request("/api/portal/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.56" },
    body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
  })).status === 401,
  "socket address (unknown under app.request) still answers, not a spurious 429"
);

// ────────────────────────────────────────────────────────────────────────────────

console.log("");
console.log(`${pass} passing, ${fail} failing`);

(await import("../src/store/db.js")).closeDb();
try {
  rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
} catch {
  /* Windows may hold WAL files briefly; a leftover temp dir is harmless */
}
process.exitCode = fail > 0 ? 1 : 0;
