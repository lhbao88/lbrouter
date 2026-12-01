/**
 * Auto-cooldown: a connection that fails upstream N times in a row is parked
 * out of rotation (cooldownUntil) so the healthier accounts serve while it
 * recovers. Runs against a local fake upstream that fails one account only.
 */
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-autocooldown-"));
process.env.DATA_DIR = TEMP_DATA_DIR;

// Every src import comes after the DATA_DIR assignment: config.ts reads it at
// module load.
const { PROVIDERS } = await import("../src/providers/index.js");
const {
  createConnection,
  deleteConnection,
  getAllConnections,
  getConnectionById,
} = await import("../src/store/repos.js");
const { resolveDirectAll } = await import("../src/strategies/resolve.js");
const { executeFallback } = await import("../src/strategies/fallback.js");
const { updateSetting, getSettings } = await import("../src/settings.js");
const { closeDb } = await import("../src/store/db.js");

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

// ── fake upstream: fails only the account whose key starts with "key-a" ─────
/**
 * `key-a` is a plain 500; `key-cap` is a per-model "No capacity available" 503;
 * everything else answers 200. The model all of them serve is the same, so a
 * capacity blip on the first key still falls through to the healthy second.
 */
const server = createServer((req, res) => {
  const auth = String(req.headers.authorization || "");
  const chunks: any[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (auth.includes("key-cap")) {
      res.writeHead(503, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ error: { message: "No capacity available for model llama-3.3-70b-versatile on the server", status: "UNAVAILABLE" } })
      );
    }
    if (auth.includes("key-a")) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Internal server error" } }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as any).port;
PROVIDERS.groq.baseUrl = `http://127.0.0.1:${port}/v1`;

// ── fixtures ───────────────────────────────────────────────────────────────
for (const c of getAllConnections()) if (c.provider === "groq") deleteConnection(c.id);

function add(label: string, priority: number) {
  return createConnection({
    provider: "groq",
    label,
    authType: "apikey",
    credentials: { apiKey: `key-${label}` },
    priority,
    models: [{ id: "llama-3.3-70b-versatile", name: "L" }],
  });
}

const a = add("a", 0);
const b = add("b", 1);

const body = { model: "llama-3.3-70b-versatile", messages: [{ role: "user", content: "hi" }] };
const targets = () => resolveDirectAll("groq", "llama-3.3-70b-versatile", "priority");

try {
  updateSetting("autoCooldownThreshold", 2);
  updateSetting("autoCooldownMs", 300_000);
  check("threshold reads back", getSettings().autoCooldownThreshold === 2);

  // Two requests: A (priority 0) fails on each and falls through to B (succeeds).
  await executeFallback(targets(), body);
  await executeFallback(targets(), body);

  const afterTwo = getConnectionById(a.id);
  check(
    "flaky connection A parked after threshold failures",
    !!afterTwo?.cooldownUntil,
    afterTwo?.cooldownUntil ?? "none"
  );

  const bAfter = getConnectionById(b.id);
  check("healthy connection B was not parked", !bAfter?.cooldownUntil);

  // A parked connection is demoted behind the healthy one in the next pool — so
  // fallback tries the healthy key first and the flaky key never burns a slot.
  // It is still present as a last resort (a sole key that is briefly cooling must
  // not vanish into a 404).
  const nextTargets = resolveDirectAll("groq", "llama-3.3-70b-versatile", "priority");
  const order = nextTargets.map((t) => t.connection.label);
  check(
    "parked connection demoted behind the healthy one",
    nextTargets[0]?.connection.id === b.id && order.includes("a"),
    order.join(",")
  );

  // Below the threshold there is still the *short* per-attempt cooldown
  // `classifyError` gives a 500 (10s), but no long auto-cooldown park. Reprovision
  // fresh accounts so the failing one racks up exactly one failure.
  for (const conn of getAllConnections()) if (conn.provider === "groq") deleteConnection(conn.id);
  const a2 = add("a2", 0);
  add("b2", 1);
  updateSetting("autoCooldownThreshold", 3);
  await executeFallback(targets(), body);
  const a2After = getConnectionById(a2.id);
  const a2Until = a2After?.cooldownUntil ? new Date(a2After.cooldownUntil).getTime() - Date.now() : 0;
  check(
    "a single failure below threshold gets only the short cooldown, not a park",
    a2Until > 0 && a2Until < 30_000,
    `${a2Until}ms`
  );

  /**
   * ── A per-model capacity 503 never parks the connection ─────────────────
   *
   * Gemini Code Assist answers 503 "No capacity available for model X" for one
   * model while the account serves another a moment later. Counting that as an
   * upstream fault drove the whole account into auto-cooldown, so every model on
   * it then looked dead. The request still falls through; the account stays up.
   */
  for (const conn of getAllConnections()) if (conn.provider === "groq") deleteConnection(conn.id);
  const cap = add("cap", 0);
  add("cap-b", 1);
  updateSetting("autoCooldownThreshold", 2);
  await executeFallback(targets(), body);
  await executeFallback(targets(), body);
  const capAfter = getConnectionById(cap.id);
  check("a per-model 503 does not park the connection", !capAfter?.cooldownUntil, capAfter?.cooldownUntil ?? "none");
} finally {
  server.close();
  closeDb();
  try {
    rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
  } catch {
    // Windows can hold the WAL files briefly; a leftover temp dir is harmless.
  }
}

console.log(`\n${pass} passing, ${fail} failing`);
if (fail > 0) process.exit(1);