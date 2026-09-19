/**
 * Per-connection request pacing.
 *
 * These guard the three things pacing promises: it caps how many requests run
 * at once, it spaces their starts, and it widens the gap when the server names a
 * rate limit — but only for connections whose effective config asks for it, so
 * the API-key fast path is untouched. The behaviour that protects an
 * account-login connection is exactly the behaviour that would slow a paid one
 * for no reason, so the split between the two defaults matters as much as the
 * gate itself.
 */
import {
  paced,
  resolvePacing,
  normalizePacing,
  defaultPacingFor,
  retryAfterMs,
  clearPacing,
} from "../src/net/pacing.js";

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

const ok = (status = 200, headers: Record<string, string> = {}) =>
  () => Promise.resolve(new Response("{}", { status, headers }));

// ── Defaults per auth category ──────────────────────────────────────────────

check(
  "oauth connections default to serialized + spaced",
  (() => {
    const p = defaultPacingFor("oauth");
    return p.maxConcurrent === 1 && p.minGapMs > 0;
  })()
);
check(
  "api-key connections default to no pacing at all",
  (() => {
    const p = defaultPacingFor("apikey");
    return p.maxConcurrent === 0 && p.minGapMs === 0 && p.jitterMs === 0;
  })()
);
check(
  "an explicit override wins over the category default",
  resolvePacing({ authType: "oauth", pacing: { maxConcurrent: 4, minGapMs: 0, jitterMs: 0 } }).maxConcurrent === 4
);
check(
  "a null pacing falls back to the category default",
  resolvePacing({ authType: "oauth", pacing: null }).maxConcurrent === 1
);

// normalizePacing rejects junk rather than trusting it into the gate.
const cleaned = normalizePacing({ maxConcurrent: -3, minGapMs: 250.7, jitterMs: NaN as any });
check("normalize clamps negatives and NaN to 0", cleaned.maxConcurrent === 0 && cleaned.jitterMs === 0, JSON.stringify(cleaned));
check("normalize floors fractional millis", cleaned.minGapMs === 250, String(cleaned.minGapMs));

// ── The no-op fast path ─────────────────────────────────────────────────────
// An all-zero config must not serialize, space, or even allocate a gate.

{
  clearPacing();
  const noop = { maxConcurrent: 0, minGapMs: 0, jitterMs: 0 };
  let peak = 0;
  let live = 0;
  const run = () =>
    paced("free", noop, async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 20));
      live--;
      return new Response("{}", { status: 200 });
    });
  const t0 = Date.now();
  await Promise.all([run(), run(), run()]);
  check("a no-op config runs all requests concurrently", peak === 3, `peak=${peak}`);
  check("a no-op config adds no spacing delay", Date.now() - t0 < 200, `${Date.now() - t0}ms`);
}

// ── Concurrency cap ─────────────────────────────────────────────────────────

{
  clearPacing();
  const cfg = { maxConcurrent: 1, minGapMs: 0, jitterMs: 0 };
  let peak = 0;
  let live = 0;
  const run = (label: string) =>
    paced("acct-A", cfg, async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 25));
      live--;
      return new Response(label, { status: 200 });
    });
  const [a, b, cRes] = await Promise.all([run("1"), run("2"), run("3")]);
  check("maxConcurrent=1 never runs two at once", peak === 1, `peak=${peak}`);
  check("every serialized request still returns", (await a.text()) === "1" && (await b.text()) === "2" && (await cRes.text()) === "3");
}

{
  clearPacing();
  const cfg = { maxConcurrent: 2, minGapMs: 0, jitterMs: 0 };
  let peak = 0;
  let live = 0;
  const run = () =>
    paced("acct-C", cfg, async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 25));
      live--;
      return new Response("{}", { status: 200 });
    });
  await Promise.all([run(), run(), run(), run()]);
  check("maxConcurrent=2 lets two run but not three", peak === 2, `peak=${peak}`);
}

// Gates are keyed per connection: different keys do not contend.
{
  clearPacing();
  const cfg = { maxConcurrent: 1, minGapMs: 0, jitterMs: 0 };
  let bothLive = false;
  let live = 0;
  const run = (key: string) =>
    paced(key, cfg, async () => {
      live++;
      if (live === 2) bothLive = true;
      await new Promise((r) => setTimeout(r, 20));
      live--;
      return new Response("{}", { status: 200 });
    });
  await Promise.all([run("X"), run("Y")]);
  check("gates are per connection, not global", bothLive);
}

// ── Spacing ─────────────────────────────────────────────────────────────────

{
  clearPacing();
  const cfg = { maxConcurrent: 0, minGapMs: 120, jitterMs: 0 };
  const starts: number[] = [];
  const run = () =>
    paced("spaced", cfg, async () => {
      starts.push(Date.now());
      return new Response("{}", { status: 200 });
    });
  await Promise.all([run(), run(), run()]);
  starts.sort((a, b) => a - b);
  const gap1 = starts[1] - starts[0];
  const gap2 = starts[2] - starts[1];
  check("consecutive starts are spaced by the floor gap", gap1 >= 100 && gap2 >= 100, `gaps=${gap1},${gap2}ms`);
}

// ── Backoff on a named limit ────────────────────────────────────────────────

{
  clearPacing();
  const cfg = { maxConcurrent: 1, minGapMs: 0, jitterMs: 0 };
  const nextGapAfter = async (first: () => Promise<Response>) => {
    await paced("acct-B", cfg, first);
    const t0 = Date.now();
    await paced("acct-B", cfg, ok(200));
    return Date.now() - t0;
  };
  const afterOk = await nextGapAfter(ok(200));
  clearPacing();
  const afterRate = await nextGapAfter(ok(429, { "retry-after": "2" }));
  check("a 429 backs the next request off by Retry-After", afterRate >= 1800, `${afterRate}ms`);
  check("a plain 200 imposes no backoff", afterOk < 500, `${afterOk}ms`);

  clearPacing();
  const after503 = await nextGapAfter(ok(503, { "retry-after": "2" }));
  check("a 503 backs off the same way", after503 >= 1800, `${after503}ms`);
}

// Retry-After parsing.
check("retry-after seconds are read", retryAfterMs(new Response("", { headers: { "retry-after": "5" } })) === 5000);
check("retry-after is clamped to the ceiling", retryAfterMs(new Response("", { headers: { "retry-after": "9999" } })) === 60_000);
check("a missing retry-after falls back to a fixed pause", retryAfterMs(new Response("", {})) === 8000);

// A slot must be released even when the request throws, or the gate wedges.
{
  clearPacing();
  const cfg = { maxConcurrent: 1, minGapMs: 0, jitterMs: 0 };
  await paced("acct-D", cfg, () => Promise.reject(new Error("boom"))).catch(() => {});
  let ran = false;
  await paced("acct-D", cfg, async () => {
    ran = true;
    return new Response("{}", { status: 200 });
  });
  check("a thrown request still releases the slot", ran);
}

clearPacing();
console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exitCode = fail > 0 ? 1 : 0;
