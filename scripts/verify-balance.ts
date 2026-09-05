/**
 * Verifies load balancing without needing live provider keys: creates several
 * connections for one provider, then checks ordering, weighting, priority
 * tiering and failure damping.
 */
import { createConnection, deleteConnection, updateConnection, getAllConnections } from "../src/store/repos.js";
import { orderConnections } from "../src/strategies/connectionPool.js";
import { resolveDirectAll } from "../src/strategies/resolve.js";

const made: string[] = [];

function add(label: string, weight: number, priority: number) {
  const conn = createConnection({
    provider: "groq",
    label,
    authType: "apikey",
    credentials: { apiKey: `sk-${label}` },
    weight,
    priority,
    models: [{ id: "llama-3.3-70b-versatile", name: "L" }],
  });
  made.push(conn.id);
  return conn;
}

function distribution(mode: any, runs = 3000) {
  const counts: Record<string, number> = {};
  for (let i = 0; i < runs; i++) {
    const first = orderConnections("groq", mode)[0];
    if (first) counts[first.label] = (counts[first.label] || 0) + 1;
  }
  return Object.fromEntries(
    Object.entries(counts).map(([k, v]) => [k, `${Math.round((v / runs) * 100)}%`])
  );
}

try {
  // Clear any pre-existing groq connections so the numbers are clean.
  for (const c of getAllConnections()) if (c.provider === "groq") deleteConnection(c.id);

  const a = add("A-w3", 3, 0);
  const b = add("B-w1", 1, 0);

  console.log("weighted, A weight 3 vs B weight 1 →", distribution("weighted"));
  console.log("round-robin →", distribution("round-robin"));

  // Priority: a lower number must win outright, regardless of weight.
  const c = add("C-backup", 10, 5);
  const ordered = orderConnections("groq", "weighted").map((x) => x.label);
  console.log("priority tiering (C is priority 5, weight 10) →", ordered.join(" → "));
  console.log("  backup last:", ordered[ordered.length - 1] === "C-backup" ? "PASS" : "FAIL");

  // Failure damping: consecutive failures must shrink A's share.
  updateConnection(a.id, { stats: { ...a.stats, consecutiveFailures: 3 } } as any);
  console.log("after 3 consecutive failures on A →", distribution("weighted"));

  // least-latency must prefer the faster connection deterministically.
  updateConnection(a.id, { stats: { ...a.stats, consecutiveFailures: 0, avgLatencyMs: 900 } } as any);
  updateConnection(b.id, { stats: { ...b.stats, avgLatencyMs: 120 } } as any);
  const fastest = orderConnections("groq", "least-latency")[0]?.label;
  console.log("least-latency picks (A=900ms, B=120ms) →", fastest, fastest === "B-w1" ? "PASS" : "FAIL");

  // Cooldown must remove a connection from rotation entirely.
  updateConnection(b.id, { cooldownUntil: new Date(Date.now() + 60_000).toISOString() } as any);
  const live = orderConnections("groq", "weighted").map((x) => x.label);
  console.log("with B cooling down →", live.join(", "), !live.includes("B-w1") ? "PASS" : "FAIL");

  // Disabled connections must also be skipped.
  updateConnection(b.id, { cooldownUntil: null, enabled: false } as any);
  const live2 = orderConnections("groq", "weighted").map((x) => x.label);
  console.log("with B disabled →", live2.join(", "), !live2.includes("B-w1") ? "PASS" : "FAIL");

  // The key fix: one target per healthy connection, so a 429 falls through.
  updateConnection(b.id, { enabled: true } as any);
  const targets = resolveDirectAll("groq", "llama-3.3-70b-versatile", "weighted");
  console.log(`resolveDirectAll → ${targets.length} targets:`, targets.map((t) => t.connection.label).join(", "));
  console.log("  fans out across all keys:", targets.length === 3 ? "PASS" : "FAIL");
} finally {
  for (const id of made) deleteConnection(id);
  console.log("\ncleaned up", made.length, "test connections");
}
