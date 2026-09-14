/**
 * Stands up a fake OpenAI-compatible server (what Ollama / vLLM / LM Studio
 * look like on the wire) and checks the whole custom-endpoint path: creation,
 * URL normalisation, model discovery against the override, a real chat
 * completion, and that the override cannot leak onto a real provider.
 */
import { createServer } from "node:http";
import { createConnection, deleteConnection, getAllConnections } from "../src/store/repos.js";
import { testConnection, discoverModels } from "../src/services/connectionTest.js";
import { resolveDirectAll } from "../src/strategies/resolve.js";
import { executeFallback } from "../src/strategies/fallback.js";

function check(name: string, pass: boolean, extra = "") {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!pass) process.exitCode = 1;
}

const seen: string[] = [];
const chatBodies: any[] = [];
const server = createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  res.setHeader("Content-Type", "application/json");

  if (req.url?.endsWith("/models")) {
    res.end(
      JSON.stringify({
        object: "list",
        data: [
          { id: "llama3.2:3b", object: "model" },
          { id: "qwen2.5-coder:7b", object: "model" },
        ],
      })
    );
    return;
  }

  if (req.url?.endsWith("/chat/completions")) {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      chatBodies.push(body);
      // Model probes start with a known prompt; emulate a provider that only
      // accepts streaming for that request while keeping the normal JSON path
      // available for the routing assertion below.
      if (body.messages?.[0]?.content === "Say OK" && body.stream !== true) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: "stream must be true for this model" } }));
        return;
      }
      if (body.messages?.[0]?.content === "Say OK" && body.stream === true) {
        res.setHeader("Content-Type", "text/event-stream");
        res.end([
          `data: ${JSON.stringify({ id: "chatcmpl-stream", model: body.model, choices: [{ delta: { role: "assistant", content: "OK from " } }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "stream" }, finish_reason: "stop" }] })}`,
          "data: [DONE]",
          "",
        ].join("\n\n"));
        return;
      }
      res.end(
        JSON.stringify({
          id: "chatcmpl-local",
          object: "chat.completion",
          model: body.model,
          choices: [
            { index: 0, message: { role: "assistant", content: "OK from local" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        })
      );
    });
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: { message: "not found" } }));
});

await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as any).port;
const root = `http://127.0.0.1:${port}`;

const made: string[] = [];

try {
  for (const c of getAllConnections()) if (c.label.startsWith("verify-custom")) deleteConnection(c.id);

  // The stored value is the full chat path; the API normalises the root form
  // for us, so mimic what it would have written.
  const conn = createConnection({
    provider: "custom",
    label: "verify-custom-local",
    authType: "apikey",
    credentials: { apiKey: "no-auth" },
    baseUrl: `${root}/v1/chat/completions`,
    models: [],
  });
  made.push(conn.id);
  check("custom connection stores its endpoint", conn.baseUrl === `${root}/v1/chat/completions`, conn.baseUrl);

  // ── model discovery must hit the override, not the registry placeholder ──
  seen.length = 0;
  const discovered = await discoverModels(conn);
  check("discovery used the override host", seen.some((s) => s.includes("/v1/models")), seen.join(", ") || "no calls");
  check("discovery came from the provider", discovered.source === "provider", `${discovered.source} ${discovered.error ?? ""}`);
  check("discovery found the local models", discovered.models.some((m) => m.id === "llama3.2:3b"), discovered.models.map((m) => m.id).join(","));

  // ── a real chat completion through the router ──
  seen.length = 0;
  const test = await testConnection(conn, "llama3.2:3b");
  check("test connection succeeds", test.success === true, test.error ?? `status ${test.status}`);
  check("test hit the local chat endpoint", seen.some((s) => s.includes("/chat/completions")), seen.join(", "));
  check("connection probe requests streaming", chatBodies.at(-1)?.stream === true, JSON.stringify(chatBodies.at(-1)));

  // ── routing resolves it like any other provider ──
  // Any real custom connection in the developer's own database also answers to
  // this alias and may outrank the fixture, so assert the fixture is *in* the
  // pool rather than that it wins the ranking.
  const pool = resolveDirectAll("custom", "llama3.2:3b");
  const target = pool.find((t) => t.connection.id === conn.id);
  check("router includes the custom target", !!target, `${pool.length} in pool`);

  if (target) {
    const retried = await executeFallback(
      [target],
      { model: "llama3.2:3b", messages: [{ role: "user", content: "Say OK" }] },
      "openai"
    );
    const retriedPayload: any = await retried.response.json();
    check(
      "non-stream request is retried as streaming",
      retriedPayload?.choices?.[0]?.message?.content === "OK from stream",
      JSON.stringify(retriedPayload).slice(0, 160)
    );
  }

  seen.length = 0;
  const result = await executeFallback(
    target ? [target] : [],
    { model: "llama3.2:3b", messages: [{ role: "user", content: "hi" }] },
    "openai"
  );
  const payload: any = result.response ? await result.response.json() : null;
  check("routed request returns content", payload?.choices?.[0]?.message?.content === "OK from local", JSON.stringify(payload).slice(0, 120));
  check("routed request went to the local server", seen.length > 0, seen.join(", "));

  // ── the test must not pick an embedding model out of a scanned catalogue ──
  // A discovered list is alphabetical, so "bge-*" sorts ahead of the chat models
  // and would fail the test on a perfectly good connection.
  const embedFirst = createConnection({
    provider: "custom",
    label: "verify-custom-embed",
    authType: "apikey",
    credentials: { apiKey: "no-auth" },
    baseUrl: `${root}/v1/chat/completions`,
    models: [
      { id: "bge-base-en", name: "BGE base" },
      { id: "nomic-embed-text", name: "Nomic embed" },
      { id: "llama3.2:3b", name: "Llama 3.2" },
    ],
  });
  made.push(embedFirst.id);
  const embedTest = await testConnection(embedFirst);
  check("test skips embedding models", embedTest.model === "llama3.2:3b", String(embedTest.model));
  check("test on embed-first catalogue succeeds", embedTest.success === true, embedTest.error ?? "");

  // With nothing but embedding models there is no better choice than the first.
  const onlyEmbed = createConnection({
    provider: "custom",
    label: "verify-custom-onlyembed",
    authType: "apikey",
    credentials: { apiKey: "no-auth" },
    baseUrl: `${root}/v1/chat/completions`,
    models: [{ id: "bge-base-en", name: "BGE base" }],
  });
  made.push(onlyEmbed.id);
  const onlyEmbedTest = await testConnection(onlyEmbed);
  check("falls back to the only model available", onlyEmbedTest.model === "bge-base-en", String(onlyEmbedTest.model));

  // ── a connection with no models at all must scan before giving up ──
  const noModels = createConnection({
    provider: "custom",
    label: "verify-custom-nomodels",
    authType: "apikey",
    credentials: { apiKey: "no-auth" },
    baseUrl: `${root}/v1/chat/completions`,
    models: [],
  });
  made.push(noModels.id);
  seen.length = 0;
  const scanned = await testConnection(noModels);
  check("test self-discovers when no model is known", scanned.success === true, scanned.error ?? "");
  check("self-discovery hit /models first", seen[0]?.includes("/v1/models") === true, seen.join(", "));
  check("discovered models were persisted", (getAllConnections().find((c) => c.id === noModels.id)?.models.length ?? 0) > 0);

  // ── the endpoint must not leak onto a fixed provider ──
  // Importing src/index.js only builds the Hono app; it listens solely when run
  // as the program, so this is safe alongside a running dev server.
  const { app } = await import("../src/index.js");
  const auth = { Authorization: `Bearer ${process.env.ADMIN_PASSWORD ?? "test123"}`, "Content-Type": "application/json" };

  const leak = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "groq", credentials: { apiKey: "k" }, baseUrl: root }),
  });
  check("baseUrl rejected on a fixed provider", leak.status === 400, `HTTP ${leak.status}`);

  // ── the API completes a bare root URL ──
  const created = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "custom", label: "verify-custom-api", baseUrl: root }),
  });
  const createdBody: any = await created.json();
  if (createdBody.id) made.push(createdBody.id);
  check("API accepts a custom connection with no key", created.status === 201, `HTTP ${created.status} ${JSON.stringify(createdBody).slice(0, 120)}`);
  check("API completes the chat path", createdBody.baseUrl === `${root}/v1/chat/completions`, String(createdBody.baseUrl));

  const anthropicCompatible = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "custom-anthropic", label: "verify-custom-anthropic", baseUrl: root }),
  });
  const anthropicCompatibleBody: any = await anthropicCompatible.json();
  if (anthropicCompatibleBody.id) made.push(anthropicCompatibleBody.id);
  check("API accepts an Anthropic-compatible connection", anthropicCompatible.status === 201, `HTTP ${anthropicCompatible.status} ${JSON.stringify(anthropicCompatibleBody).slice(0, 120)}`);
  check("API completes the Messages path", anthropicCompatibleBody.baseUrl === `${root}/v1/messages`, String(anthropicCompatibleBody.baseUrl));

  // ── and rejects a nonsense endpoint ──
  const bad = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "custom", baseUrl: "ftp://nope" }),
  });
  check("nonsense endpoint rejected", bad.status === 400, `HTTP ${bad.status}`);

  const missing = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "custom" }),
  });
  check("missing endpoint rejected", missing.status === 400, `HTTP ${missing.status}`);
} finally {
  for (const id of made) deleteConnection(id);
  server.close();
  console.log("\ndone");
  // The imported app opens listeners; nothing else to wait for.
  process.exit(process.exitCode ?? 0);
}
