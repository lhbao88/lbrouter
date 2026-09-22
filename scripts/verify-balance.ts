/**
 * Load balancing: which connection of a provider serves a request, in what
 * order, and which are skipped.
 *
 * This is the part users notice when it is wrong — one API key soaking up every
 * request while three sit idle, or a 429 failing the call instead of falling
 * through to the next key. The distributions are sampled rather than mocked
 * (weighted ordering is deliberately random), so every statistical assertion
 * here uses a tolerance many standard deviations wide: at 4000 runs a 75/25
 * split has a standard deviation of 0.7 points, and nothing below is tighter
 * than 5.
 */
import {
  createConnection,
  deleteConnection,
  updateConnection,
  getAllConnections,
} from "../src/store/repos.js";
import {
  orderConnections,
  pickConnection,
  getHealthyConnections,
  resetPool,
} from "../src/strategies/connectionPool.js";
import { resolveDirectAll } from "../src/strategies/resolve.js";
import { getSettings, updateSetting } from "../src/settings.js";
import type { Connection } from "../src/types.js";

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

const PROVIDER = "groq";
const MODEL = "llama-3.3-70b-versatile";
const made: string[] = [];

function add(label: string, weight = 1, priority = 0): Connection {
  const conn = createConnection({
    provider: PROVIDER,
    label,
    authType: "apikey",
    credentials: { apiKey: `sk-${label}` },
    weight,
    priority,
    models: [{ id: MODEL, name: "L" }],
  });
  made.push(conn.id);
  return conn;
}

/** Wipe the pool between sections so one section's fixtures cannot skew another. */
function clear() {
  for (const c of getAllConnections()) {
    if (c.provider === PROVIDER) {
      deleteConnection(c.id);
      const at = made.indexOf(c.id);
      if (at >= 0) made.splice(at, 1);
    }
  }
  resetPool(PROVIDER);
}

function stats(conn: Connection, patch: Partial<Connection["stats"]>) {
  updateConnection(conn.id, { stats: { ...conn.stats, ...patch } } as any);
}

/** How often each connection lands first, as a percentage. */
function shares(mode: any, runs = 4000): Record<string, number> {
  const counts: Record<string, number> = {};
  for (let i = 0; i < runs; i++) {
    const first = orderConnections(PROVIDER, mode)[0];
    if (first) counts[first.label] = (counts[first.label] || 0) + 1;
  }
  const out: Record<string, number> = {};
  for (const [label, n] of Object.entries(counts)) out[label] = (n / runs) * 100;
  return out;
}

function show(s: Record<string, number>): string {
  return Object.entries(s)
    .map(([k, v]) => `${k} ${v.toFixed(1)}%`)
    .join(", ");
}

const restorePenalty = getSettings().maxFailurePenalty;

try {
  clear();

  // ──────────────────────────────────────────────────────────────────────────────
  // 1. Who is eligible at all
  // ──────────────────────────────────────────────────────────────────────────────
  // Every one of these used to be a request routed to a key that cannot work.

  const live = add("live");
  const off = add("disabled");
  const cooling = add("cooling");
  const broken = add("no-credential");

  updateConnection(off.id, { enabled: false });
  updateConnection(cooling.id, { cooldownUntil: new Date(Date.now() + 60_000).toISOString() });
  updateConnection(broken.id, { credentials: {} });

  let healthy = getHealthyConnections(PROVIDER).map((c) => c.label);
  check("a disabled connection is skipped", !healthy.includes("disabled"), healthy.join(","));
  check("a cooling connection is skipped", !healthy.includes("cooling"), healthy.join(","));
  // An unreadable credential is worse than none: it authenticates as nothing.
  check("a connection with no credential is skipped", !healthy.includes("no-credential"), healthy.join(","));
  check("the healthy one is kept", healthy.includes("live"), healthy.join(","));

  // An elapsed cooldown must return the connection to rotation on its own — there
  // is no sweeper, so an "expired" check that reads as "still cooling" would park
  // a working key forever.
  updateConnection(cooling.id, { cooldownUntil: new Date(Date.now() - 1000).toISOString() });
  healthy = getHealthyConnections(PROVIDER).map((c) => c.label);
  check("an elapsed cooldown returns to rotation", healthy.includes("cooling"), healthy.join(","));

  clear();
  check("an empty pool picks nothing rather than throwing", pickConnection(PROVIDER, "weighted") === null);
  check("an empty pool orders an empty list", orderConnections(PROVIDER, "weighted").length === 0);

  // ──────────────────────────────────────────────────────────────────────────────
  // 2. Round-robin
  // ──────────────────────────────────────────────────────────────────────────────

  clear();
  const rrA = add("rr-A");
  const rrB = add("rr-B");
  const rrC = add("rr-C");

  const cycle = Array.from({ length: 6 }, () => orderConnections(PROVIDER, "round-robin")[0].label);
  check(
    "round-robin advances one connection per call",
    cycle[0] !== cycle[1] && cycle[1] !== cycle[2] && cycle[0] === cycle[3],
    cycle.join(" → ")
  );
  check("round-robin repeats with the pool's period", cycle.slice(0, 3).join() === cycle.slice(3).join(), cycle.join(" → "));

  const rr = shares("round-robin", 3000);
  check(
    "round-robin splits evenly across three keys",
    Object.values(rr).every((v) => Math.abs(v - 33.3) < 1),
    show(rr)
  );

  // The whole point of returning a list: a 429 on the first key has somewhere to go.
  const rrOrder = orderConnections(PROVIDER, "round-robin");
  check("every healthy connection is offered as a fallback", rrOrder.length === 3, `${rrOrder.length}`);
  check("no connection is offered twice", new Set(rrOrder.map((c) => c.id)).size === 3);

  // ──────────────────────────────────────────────────────────────────────────────
  // 3. Weighted
  // ──────────────────────────────────────────────────────────────────────────────
  // A weight-3 key is meant to take three times the traffic of a weight-1 key.
  // The old version of this script printed the split without checking it, so a
  // shuffle that ignored weight entirely would have passed.

  clear();
  const w3 = add("w3", 3);
  const w1 = add("w1", 1);

  const weighted = shares("weighted");
  check("weight decides the share, 3:1 → ~75/25", Math.abs((weighted["w3"] ?? 0) - 75) < 5, show(weighted));
  check("the lighter key still gets its quarter", Math.abs((weighted["w1"] ?? 0) - 25) < 5, show(weighted));

  const wOrder = orderConnections(PROVIDER, "weighted");
  check("weighted returns the whole pool, shuffled", wOrder.length === 2 && new Set(wOrder.map((c) => c.id)).size === 2);

  // A weight of zero must not remove a connection or divide by nothing.
  clear();
  add("zero", 0);
  add("normal", 1);
  const zeroed = shares("weighted", 2000);
  check("a zero weight is treated as usable, not excluded", (zeroed["zero"] ?? 0) > 5, show(zeroed));

  // ──────────────────────────────────────────────────────────────────────────────
  // 4. Failure damping
  // ──────────────────────────────────────────────────────────────────────────────
  // A key that is failing but not yet in cooldown should stop attracting traffic
  // by itself, or every request pays for its failure first.

  clear();
  const flaky = add("flaky", 3);
  add("steady", 1);

  const before = shares("weighted");
  stats(flaky, { consecutiveFailures: 3 });
  const after = shares("weighted");
  check(
    "consecutive failures shrink a key's share",
    (after["flaky"] ?? 0) < (before["flaky"] ?? 0) - 20,
    `${show(before)} → ${show(after)}`
  );
  // Three halvings of weight 3 is 0.375 against 1, so the flaky key should now be
  // taking well under a third of the traffic it used to dominate.
  check("the damped key falls behind the healthy one", (after["flaky"] ?? 0) < 40, show(after));

  // The damping is capped, so a key that has failed 50 times is not driven to
  // effectively zero and denied the one request that would prove it recovered.
  stats(flaky, { consecutiveFailures: 50 });
  const floored = shares("weighted");
  check(
    "damping stops at maxFailurePenalty",
    Math.abs((floored["flaky"] ?? 0) - (after["flaky"] ?? 0)) < 5,
    `3 failures: ${show(after)} | 50 failures: ${show(floored)}`
  );
  check("a long-failing key still gets a probe", (floored["flaky"] ?? 0) > 1, show(floored));

  // The cap is a setting, so it has to actually be read rather than baked in.
  updateSetting("maxFailurePenalty", 0);
  stats(flaky, { consecutiveFailures: 5 });
  const undamped = shares("weighted");
  check(
    "maxFailurePenalty 0 disables damping",
    Math.abs((undamped["flaky"] ?? 0) - 75) < 5,
    show(undamped)
  );
  updateSetting("maxFailurePenalty", restorePenalty);

  // ──────────────────────────────────────────────────────────────────────────────
  // 5. Priority tiers
  // ──────────────────────────────────────────────────────────────────────────────
  // Priority is how a user says "spend the cheap key first, keep the expensive
  // one for when it runs dry" — so weight must not be able to override it.

  clear();
  const cheap = add("primary", 1, 0);
  const spare = add("backup", 10, 5);

  for (const mode of ["weighted", "round-robin", "least-latency", "priority"] as const) {
    const ordered = orderConnections(PROVIDER, mode).map((c) => c.label);
    check(`${mode}: the backup tier stays behind the primary`, ordered[ordered.length - 1] === "backup", ordered.join(" → "));
  }

  const heavy = shares("weighted", 2000);
  check("a heavy backup never outranks a light primary", (heavy["backup"] ?? 0) === 0, show(heavy));

  // …but it must still be reachable, or the "spare key" is decoration.
  updateConnection(cheap.id, { cooldownUntil: new Date(Date.now() + 60_000).toISOString() });
  const fallenBack = orderConnections(PROVIDER, "weighted").map((c) => c.label);
  check("the backup serves when the primary tier is out", fallenBack[0] === "backup", fallenBack.join(" → "));
  updateConnection(cheap.id, { cooldownUntil: null });

  // Several tiers must stay in order, not just two.
  const middle = add("middle", 1, 2);
  const tiers = orderConnections(PROVIDER, "weighted").map((c) => c.label);
  check("tiers are ordered by priority number", tiers.join() === "primary,middle,backup", tiers.join(" → "));
  deleteConnection(middle.id);
  made.splice(made.indexOf(middle.id), 1);

  // ──────────────────────────────────────────────────────────────────────────────
  // 6. Least latency
  // ──────────────────────────────────────────────────────────────────────────────

  clear();
  const slow = add("slow-900ms");
  const quick = add("quick-120ms");
  const fresh = add("never-used");

  stats(slow, { avgLatencyMs: 900, totalRequests: 10 });
  stats(quick, { avgLatencyMs: 120, totalRequests: 10 });

  const byLatency = orderConnections(PROVIDER, "least-latency").map((c) => c.label);
  /**
   * An unmeasured connection goes first, not last: avgLatencyMs is 0 until a
   * request completes, and treating 0 as "slowest" means a newly added key is
   * never picked, so never measured, so never picked.
   */
  check("an unmeasured connection is probed first", byLatency[0] === "never-used", byLatency.join(" → "));
  check("measured connections follow fastest-first", byLatency.slice(1).join() === "quick-120ms,slow-900ms", byLatency.join(" → "));

  stats(fresh, { avgLatencyMs: 400, totalRequests: 1 });
  const measured = orderConnections(PROVIDER, "least-latency").map((c) => c.label);
  check("once measured it takes its real place", measured.join() === "quick-120ms,never-used,slow-900ms", measured.join(" → "));
  check("least-latency is deterministic", orderConnections(PROVIDER, "least-latency").map((c) => c.label).join() === measured.join());

  // ──────────────────────────────────────────────────────────────────────────────
  // 7. What the router actually receives
  // ──────────────────────────────────────────────────────────────────────────────
  // orderConnections is only useful if the resolution layer passes the whole list
  // through: one target per key is what turns a 429 into a retry instead of a
  // failed request.

  clear();
  const k1 = add("key-1", 1);
  add("key-2", 1);
  add("key-3", 1);

  const targets = resolveDirectAll(PROVIDER, MODEL, "weighted");
  check("one target per healthy key", targets.length === 3, `${targets.length} target(s)`);
  check("each target is a distinct connection", new Set(targets.map((t) => t.connection.id)).size === 3);
  check("every target carries the requested model", targets.every((t) => t.model === MODEL), targets.map((t) => t.model).join(","));

  // A connection that does not list the model must not be offered for it, or the
  // fallback chain spends its attempts on 404s.
  updateConnection(k1.id, { models: [{ id: "some-other-model", name: "X" }] });
  const filtered = resolveDirectAll(PROVIDER, MODEL, "weighted");
  check("a key without the model is not a target for it", !filtered.some((t) => t.connection.id === k1.id), `${filtered.length} target(s)`);

  updateConnection(k1.id, { enabled: false });
  const enabledOnly = resolveDirectAll(PROVIDER, MODEL, "round-robin");
  check("a disabled key contributes no target", enabledOnly.length === 2, `${enabledOnly.length}`);

  // The registry id and its alias must resolve to the same pool.
  check(
    "the provider alias resolves to the same targets",
    resolveDirectAll("groq", MODEL, "round-robin").length === enabledOnly.length
  );

  // ──────────────────────────────────────────────────────────────────────────────
  // 8. The default balance mode is the configured setting
  // ──────────────────────────────────────────────────────────────────────────────
  // A request that names no mode — every real one — must honour the operator's
  // choice on the Settings tab, not a hard-coded default. "priority" is the one
  // whose order is deterministic, so it is what proves the setting is read.

  clear();
  const restoreMode = getSettings().balanceMode;
  const lead = add("lead", 1, 0);
  const spareKey = add("spare", 1, 5);

  updateSetting("balanceMode", "priority");
  const defaulted = resolveDirectAll(PROVIDER, MODEL).map((t) => t.connection.id);
  check(
    "resolveDirectAll with no mode follows the balanceMode setting",
    defaulted[0] === lead.id && defaulted[defaulted.length - 1] === spareKey.id,
    `${defaulted.length} target(s)`
  );
  updateSetting("balanceMode", restoreMode);

  // ──────────────────────────────────────────────────────────────────────────────
  // 9. A compatible endpoint's keys balance the same way
  // ──────────────────────────────────────────────────────────────────────────────
  // A prefixed endpoint used to order its keys in raw priority regardless of the
  // mode. It must now go through the same balancer — narrowed to its own keys —
  // so weight actually spreads traffic across a gateway's accounts.

  for (const c of getAllConnections()) if (c.label?.startsWith("bal-prefix")) deleteConnection(c.id);
  const endpoint = "http://127.0.0.1:59999/v1/chat/completions";
  const p1 = createConnection({
    provider: "custom", label: "bal-prefix-heavy", authType: "apikey",
    credentials: { apiKey: "k" }, baseUrl: endpoint, modelPrefix: "balgw",
    weight: 9, priority: 0, models: [{ id: "m", name: "m" }],
  });
  const p2 = createConnection({
    provider: "custom", label: "bal-prefix-light", authType: "apikey",
    credentials: { apiKey: "k" }, baseUrl: endpoint, modelPrefix: "balgw",
    weight: 1, priority: 0, models: [{ id: "m", name: "m" }],
  });
  made.push(p1.id, p2.id);

  const prefixPool = resolveDirectAll("balgw", "m", "weighted");
  check("a prefixed endpoint resolves all its keys", prefixPool.length === 2, `${prefixPool.length}`);
  check(
    "and addresses them under the prefix",
    prefixPool.every((t) => t.address === "balgw/m"),
    prefixPool.map((t) => t.address).join(", ")
  );

  let heavyFirst = 0;
  for (let i = 0; i < 400; i++) {
    if (resolveDirectAll("balgw", "m", "weighted")[0].connection.id === p1.id) heavyFirst++;
  }
  check(
    "weighted balancing biases a prefixed endpoint by weight",
    heavyFirst > 240,
    `heavy led ${heavyFirst}/400 (≈360 expected)`
  );
} finally {
  updateSetting("maxFailurePenalty", restorePenalty);
  for (const id of made) deleteConnection(id);
  for (const c of getAllConnections()) if (c.provider === PROVIDER) deleteConnection(c.id);
  resetPool(PROVIDER);
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exitCode = fail > 0 ? 1 : 0;
