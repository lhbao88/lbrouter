/**
 * End-to-end check of the request path without real provider keys: points the
 * groq transport at a local server that can be told to fail, then verifies
 * fallthrough, cooldown, usage logging and streaming.
 */
import { createServer } from "node:http";
import { PROVIDERS } from "../src/providers/index.js";
import {
  createConnection,
  deleteConnection,
  getAllConnections,
  getConnectionById,
  getUsageLogs,
  clearUsageLogs,
} from "../src/store/repos.js";
import { resolveDirectAll } from "../src/strategies/resolve.js";
import { executeFallback } from "../src/strategies/fallback.js";

// ── fake upstream ──────────────────────────────────────────────────────────

let mode: "ok" | "429" | "500" | "401" | "429-then-ok" = "ok";
const hits: string[] = [];

const server = createServer((req, res) => {
  const auth = String(req.headers.authorization || "");
  hits.push(auth.replace("Bearer ", ""));
  const attempt = hits.length;

  const body: any[] = [];
  req.on("data", (c) => body.push(c));
  req.on("end", () => {
    const payload = JSON.parse(Buffer.concat(body).toString() || "{}");

    // Rate-limit only the first attempt so the second key can answer.
    if (mode === "429-then-ok" && attempt === 1) {
      res.writeHead(429, { "Content-Type": "application/json", "retry-after": "1" });
      return res.end(JSON.stringify({ error: { message: "Rate limit reached" } }));
    }

    if (mode === "429") {
      res.writeHead(429, { "Content-Type": "application/json", "retry-after": "1" });
      return res.end(JSON.stringify({ error: { message: "Rate limit reached" } }));
    }
    if (mode === "500") {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Internal server error" } }));
    }
    if (mode === "401") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
    }

    if (payload.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-fake",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: payload.model,
        choices: [{ index: 0, message: { role: "assistant", content: "Hello from fake" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
      })
    );
  });
});

await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as any).port;

// Redirect the groq transport at the fake upstream.
PROVIDERS.groq.baseUrl = `http://127.0.0.1:${port}/v1`;

// ── fixtures ───────────────────────────────────────────────────────────────

const made: string[] = [];
for (const c of getAllConnections()) if (c.provider === "groq") deleteConnection(c.id);

function add(label: string, priority: number) {
  const conn = createConnection({
    provider: "groq",
    label,
    authType: "apikey",
    credentials: { apiKey: `key-${label}` },
    priority,
    models: [{ id: "llama-3.3-70b-versatile", name: "L" }],
  });
  made.push(conn.id);
  return conn;
}

const first = add("first", 0);
const second = add("second", 1);

const body = { model: "llama-3.3-70b-versatile", messages: [{ role: "user", content: "hi" }] };
const targets = () => resolveDirectAll("groq", "llama-3.3-70b-versatile", "priority");

function check(name: string, pass: boolean, extra = "") {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!pass) process.exitCode = 1;
}

try {
  clearUsageLogs();

  // 1. Happy path.
  hits.length = 0;
  mode = "ok";
  let result = await executeFallback(targets(), body);
  let json: any = await result.response.json();
  check("success returns content", json.choices?.[0]?.message?.content === "Hello from fake");
  check("only one upstream call", hits.length === 1, `${hits.length} calls`);
  check("usage row has tokens", getUsageLogs(1)[0]?.promptTokens === 9);

  // 2. 429 on the first key must fall through to the second.
  hits.length = 0;
  clearUsageLogs();
  mode = "429-then-ok";
  result = await executeFallback(targets(), body);
  json = await result.response.json();
  check("429 falls through to the next key", result.attempts === 2, `attempts=${result.attempts}`);
  check("second key answered", json.choices?.[0]?.message?.content === "Hello from fake");
  check("both keys were tried", new Set(hits).size === 2, hits.join(","));
  check("two usage rows written", getUsageLogs(10).length === 2);
  check("first key put in cooldown", !!getConnectionById(first.id)?.cooldownUntil);
  check("retry-after honoured", (getUsageLogs(10).find((l) => l.status === 429)?.status ?? 0) === 429);

  // 3. 401 must NOT fall through — a bad key is not fixed by retrying elsewhere.
  hits.length = 0;
  clearUsageLogs();
  mode = "401";
  result = await executeFallback(targets(), body);
  check("401 does not fall through", result.attempts === 1, `attempts=${result.attempts}`);
  check("401 status preserved", result.response.status === 401);
  json = await result.response.json();
  check("401 is OpenAI-shaped", json.error?.type === "upstream_error", JSON.stringify(json.error));

  // 4. 500 must fall through. Clear the cooldown left by case 2 first, or only
  // one target is healthy and there is nothing to fall through to.
  const { updateConnection: reset } = await import("../src/store/repos.js");
  reset(first.id, { cooldownUntil: null, lastError: null });
  reset(second.id, { cooldownUntil: null, lastError: null });
  hits.length = 0;
  clearUsageLogs();
  mode = "500";
  result = await executeFallback(targets(), body, "openai", { combo: "testcombo" });
  check("5xx exhausts all targets", result.attempts === 2, `attempts=${result.attempts}`);
  check("errors collected per target", result.errors.length === 2, JSON.stringify(result.errors));
  check("combo recorded in usage", getUsageLogs(10)[0]?.combo === "testcombo");

  // 5. Streaming.
  hits.length = 0;
  clearUsageLogs();
  mode = "ok";
  // Cooldowns from the 500s above would hide both keys, so clear them.
  reset(first.id, { cooldownUntil: null, lastError: null });
  reset(second.id, { cooldownUntil: null, lastError: null });

  result = await executeFallback(targets(), { ...body, stream: true });
  check("stream content-type", result.response.headers.get("content-type") === "text/event-stream");
  const text = await result.response.text();
  check("stream carries deltas", text.includes("Hel") && text.includes("[DONE]"), `${text.length} bytes`);
  await new Promise((r) => setTimeout(r, 50));
  check("stream logged usage", getUsageLogs(10).length >= 1, `${getUsageLogs(10).length} rows`);

  // ── a client that hangs up mid-stream must not be blamed on the upstream ──
  // Otherwise pressing stop in an IDE damps the connection's balancing weight.
  hits.length = 0;
  clearUsageLogs();
  reset(first.id, { cooldownUntil: null, lastError: null });
  const before = getConnectionById(first.id)!.stats.consecutiveFailures;

  const streamed = await executeFallback(targets(), { ...body, stream: true });
  const reader = streamed.response.body!.getReader();
  await reader.read(); // take one chunk, then walk away
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 150));

  const after = getConnectionById(first.id)!.stats.consecutiveFailures;
  check("client abort does not fail the connection", after === before, `${before} → ${after}`);

  const abortRow = getUsageLogs(10)[0];
  check("client abort is logged as 499", abortRow?.status === 499, `status ${abortRow?.status}`);
  check("client abort names the cause", /client disconnected/.test(abortRow?.error ?? ""), String(abortRow?.error));
} finally {
  for (const id of made) deleteConnection(id);
  clearUsageLogs();
  server.close();
  console.log("\ndone");
}
