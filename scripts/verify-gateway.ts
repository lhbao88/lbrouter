/**
 * Regressions for the HTTP gateway layer: response header hygiene, model-aware
 * connection selection, request validation, and OAuth redirect construction.
 *
 * These all sit between the client and the strategies, which the other verify
 * scripts exercise from the inside; nothing covered the boundary itself.
 */
import { createServer, type Server } from "node:http";
import { gzipSync } from "node:zlib";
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

// ────────────────────────────────────────────────────────────────────────────────
// 1. Header hygiene
// ────────────────────────────────────────────────────────────────────────────────
// passthrough() is module-private, so drive it through the real route. A gzipping
// upstream is the case that used to hand the client a contradictory response.

const completion = JSON.stringify({
  id: "chatcmpl-gw", object: "chat.completion", created: 1, model: "gw-chat",
  choices: [{ index: 0, message: { role: "assistant", content: "GATEWAY" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

function gzipUpstream(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gw-chat" }] }));
        return;
      }
      const gz = gzipSync(Buffer.from(completion));
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(gz.length),
        // Deliberately hop-by-hop: these describe our socket, not the client's.
        connection: "keep-alive",
      });
      res.end(gz);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as any).port }));
  });
}

const { server: upstream, port: upPort } = await gzipUpstream();

const repos = await import("../src/store/repos.js");
const conn = repos.createConnection({
  provider: "custom", label: "gw-gzip", authType: "apikey",
  credentials: { apiKey: "no-auth" },
  baseUrl: `http://127.0.0.1:${upPort}/v1/chat/completions`,
  proxyIds: [], proxyStrategy: "none", enabled: true,
  cooldownUntil: null, lastError: null, weight: 1, priority: 0,
  models: [{ id: "gw-chat", name: "gw-chat" }],
});

const { executeFallback } = await import("../src/strategies/fallback.js");
const { resolveDirectAll } = await import("../src/strategies/resolve.js");

// ────────────────────────────────────────────────────────────────────────────────
// 2. Model-aware selection
// ────────────────────────────────────────────────────────────────────────────────
// Two "custom" connections are two different servers. A request for a model only
// one of them has must not be offered to the other: that wastes the request and
// records a failure against a healthy connection.

const other = repos.createConnection({
  provider: "custom", label: "gw-other-box", authType: "apikey",
  credentials: { apiKey: "no-auth" },
  baseUrl: "http://127.0.0.1:1/v1/chat/completions", // never reached
  proxyIds: [], proxyStrategy: "none", enabled: true,
  cooldownUntil: null, lastError: null, weight: 1, priority: 0,
  models: [{ id: "totally-different-model", name: "totally-different-model" }],
});

const ids = (list: Array<{ connection: Connection }>) => list.map((t) => t.connection.id);

const forGwChat = resolveDirectAll("custom", "gw-chat");
check(
  "a connection that lacks the model is excluded",
  !ids(forGwChat).includes(other.id),
  `${forGwChat.length} target(s), gw-other-box absent`
);
check("the connection that serves the model is included", ids(forGwChat).includes(conn.id));

// An unscanned connection cannot be proven to lack the model, so it stays.
const unscanned = repos.createConnection({
  provider: "custom", label: "gw-unscanned", authType: "apikey",
  credentials: { apiKey: "no-auth" },
  baseUrl: "http://127.0.0.1:1/v1/chat/completions",
  proxyIds: [], proxyStrategy: "none", enabled: true,
  cooldownUntil: null, lastError: null, weight: 1, priority: 0,
  models: [],
});
check(
  "an unscanned connection stays a candidate",
  ids(resolveDirectAll("custom", "gw-chat")).includes(unscanned.id)
);

// When nothing advertises the model, keep everything so the caller still gets a
// real upstream error rather than "no healthy connection".
repos.updateConnection(unscanned.id, { models: [{ id: "x", name: "x" }] });
const nobodyHasIt = resolveDirectAll("custom", "model-no-one-has");
check(
  "nothing advertising the model still yields targets",
  nobodyHasIt.length > 0,
  `${nobodyHasIt.length} target(s)`
);
repos.updateConnection(unscanned.id, { models: [] });

// A model the serving connection has, requested while a lacking one is ranked
// first, must still reach the right box and succeed.
const routed = await executeFallback(
  resolveDirectAll("custom", "gw-chat"),
  { model: "gw-chat", messages: [{ role: "user", content: "hi" }] },
  "openai"
);
const routedBody: any = await routed.response.clone().json().catch(() => null);
check(
  "request reaches the box that serves the model",
  routedBody?.choices?.[0]?.message?.content === "GATEWAY",
  String(routedBody?.choices?.[0]?.message?.content ?? routed.response.status)
);

// ────────────────────────────────────────────────────────────────────────────────
// 3. Header hygiene, asserted on the real route
// ────────────────────────────────────────────────────────────────────────────────
// app.request() drives the real route stack in-process. Importing src/index.js
// does not listen — start() is only called when it runs as the program.

const { key: apiKey, apiKey: keyRow } = repos.createApiKey("gw-verify-key");
const { app } = await import("../src/index.js");

// Everything logged from here on came through the real route, so it must carry
// the key. The direct executeFallback call above deliberately has none, and the
// database may already hold rows from a previous run.
const preRouteIds = new Set(repos.getUsageLogs(1000).map((l) => l.id));

const res = await app.request("/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({ model: "custom/gw-chat", messages: [{ role: "user", content: "hi" }] }),
});

const bytes = Buffer.from(await res.clone().arrayBuffer());
check("gzipped upstream returns 200", res.status === 200, `status ${res.status}`);
check(
  "content-encoding is not forwarded over a decoded body",
  res.headers.get("content-encoding") === null,
  `got ${res.headers.get("content-encoding") ?? "(none)"}`
);
const declared = res.headers.get("content-length");
check(
  "no content-length that contradicts the body",
  declared === null || Number(declared) === bytes.length,
  `declared ${declared ?? "(none)"}, actual ${bytes.length}`
);
const hop = ["connection", "keep-alive", "transfer-encoding", "trailer", "upgrade"]
  .filter((h) => res.headers.get(h) !== null);
check("hop-by-hop headers are not forwarded", hop.length === 0, hop.join(", ") || "none");
let parsed: any = null;
try { parsed = JSON.parse(bytes.toString("utf8")); } catch { /* reported below */ }
check(
  "client can parse the body it was handed",
  parsed?.choices?.[0]?.message?.content === "GATEWAY",
  String(parsed?.choices?.[0]?.message?.content ?? bytes.toString("utf8").slice(0, 40))
);
check("content-type survives", (res.headers.get("content-type") ?? "").includes("application/json"));

// The public Responses surface is translated at the gateway edge, then uses the
// same routing pool as chat completions. This proves it is not merely an
// outbound-only translator for the Codex provider.
const responsesRes = await app.request("/v1/responses", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({ model: "custom/gw-chat", input: "hello from Responses" }),
});
const responsesBody: any = await responsesRes.clone().json().catch(() => null);
check("Responses API accepts a string input", responsesRes.status === 200, `status ${responsesRes.status}`);
check(
  "Responses API returns a completed response object",
  responsesBody?.object === "response" && responsesBody?.status === "completed" && responsesBody?.output?.[0]?.content?.[0]?.text === "GATEWAY",
  JSON.stringify(responsesBody).slice(0, 150)
);

/**
 * Anthropic Messages surface, end to end.
 *
 * The route existed but nothing drove a real request through it: the gateway
 * tests covered gating only. A Claude Code-style client sends `x-api-key`,
 * `anthropic-version`, `max_tokens`, and expects an Anthropic envelope (or
 * Anthropic SSE), while the executor speaks to a `claude` upstream. A fake
 * Anthropic server stands in for the upstream so this runs without a provider.
 */
const anthropicUpstream = createServer((req, res) => {
  const body: any[] = [];
  req.on("data", (c) => body.push(c));
  req.on("end", () => {
    const payload = JSON.parse(Buffer.concat(body).toString() || "{}");
    if (payload.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: message_start\n");
      res.write(`data: ${JSON.stringify({ type: "message_start", message: { id: "msg_gw", role: "assistant", content: [], model: payload.model, usage: { input_tokens: 3, output_tokens: 0 } } })}\n\n`);
      res.write("event: content_block_start\n");
      res.write(`data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
      res.write("event: content_block_delta\n");
      res.write(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "CLAUDEGW" } })}\n\n`);
      res.write("event: content_block_stop\n");
      res.write(`data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
      res.write("event: message_delta\n");
      res.write(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`);
      res.write("event: message_stop\n");
      res.write(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      return res.end();
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "msg_gw", type: "message", role: "assistant", model: payload.model,
      content: [{ type: "text", text: "CLAUDEGW" }],
      stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 2 },
    }));
  });
});
await new Promise<void>((resolve) => anthropicUpstream.listen(0, "127.0.0.1", () => resolve()));
const anthropicPort = (anthropicUpstream.address() as any).port;

const antConn = repos.createConnection({
  provider: "custom-anthropic", label: "gw-anthropic", authType: "apikey",
  credentials: { apiKey: "ant-secret" },
  baseUrl: `http://127.0.0.1:${anthropicPort}/v1/messages`,
  modelPrefix: "gw-ant",
  proxyIds: [], proxyStrategy: "none", enabled: true,
  cooldownUntil: null, lastError: null, weight: 1, priority: 0,
  models: [{ id: "claude-gw", name: "claude-gw" }],
} as any);

const claudeJson = await app.request("/v1/messages", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
  },
  body: JSON.stringify({ model: "gw-ant/claude-gw", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
});
const claudeJsonBody: any = await claudeJson.clone().json().catch(() => null);
check("Anthropic Messages accepts x-api-key", claudeJson.status === 200, `status ${claudeJson.status}`);
check(
  "Anthropic Messages returns an Anthropic envelope",
  claudeJsonBody?.type === "message" && claudeJsonBody?.content?.[0]?.text === "CLAUDEGW",
  JSON.stringify(claudeJsonBody).slice(0, 150)
);
check(
  "Anthropic Messages echoes anthropic-version",
  claudeJson.headers.get("anthropic-version") === "2023-06-01",
  String(claudeJson.headers.get("anthropic-version"))
);

const claudeStream = await app.request("/v1/messages", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey}`,
    "anthropic-version": "2023-06-01",
  },
  body: JSON.stringify({ model: "gw-ant/claude-gw", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] }),
});
const claudeStreamText = await claudeStream.clone().text();
check("Anthropic Messages streams SSE", claudeStream.status === 200 && (claudeStream.headers.get("content-type") || "").includes("text/event-stream"), String(claudeStream.headers.get("content-type")));
check(
  "Anthropic stream carries content and a terminal event",
  /CLAUDEGW/.test(claudeStreamText) && claudeStreamText.includes("message_stop"),
  claudeStreamText.slice(0, 160)
);

const claudeBad = await app.request("/v1/messages", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({ model: "gw-ant/claude-gw", max_tokens: 64, messages: [] }),
});
const claudeBadBody: any = await claudeBad.clone().json().catch(() => null);
check("Anthropic validation uses its error envelope", claudeBad.status === 400 && claudeBadBody?.type === "error", JSON.stringify(claudeBadBody).slice(0, 120));

await new Promise<void>((resolve) => anthropicUpstream.close(() => resolve()));
repos.deleteConnection(antConn.id);

// ────────────────────────────────────────────────────────────────────────────────
// 4. Request validation
// ────────────────────────────────────────────────────────────────────────────────

const badJson = await app.request("/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
  body: "{not json",
});
check("malformed JSON is a 400, not a 500", badJson.status === 400, `status ${badJson.status}`);

const arrayBody = await app.request("/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
  body: "[1,2,3]",
});
check("a non-object body is a 400", arrayBody.status === 400, `status ${arrayBody.status}`);

const noKey = await app.request("/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "custom/gw-chat", messages: [{ role: "user", content: "x" }] }),
});
check("a missing API key is a 401", noKey.status === 401, `status ${noKey.status}`);

// ────────────────────────────────────────────────────────────────────────────────
// 5. Model name resolution
// ────────────────────────────────────────────────────────────────────────────────
// Every case below used to reach the catch-all and come back as HTTP 500 — which
// also tells an SDK to retry a request that can never succeed. Two of them are
// not even mistakes: a bare "gpt-4o" is what every OpenAI client sends by
// default, and "openai/..." is the provider name users know (the alias is "oai").

const { ModelResolutionError } = await import("../src/strategies/resolve.js");

async function chat(model: string): Promise<Response> {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
}

const bare = await chat("gw-chat");
const bareBody: any = await bare.clone().json().catch(() => null);
check(
  "a bare model id routes to the provider that serves it",
  bare.status === 200 && bareBody?.choices?.[0]?.message?.content === "GATEWAY",
  `status ${bare.status}`
);

let aliasThrew = false;
try {
  resolveDirectAll("openai", "gpt-4o");
} catch {
  aliasThrew = true;
}
check("a registry id works where the alias is expected", !aliasThrew);

const unknownProvider = await chat("notaprovider/some-model");
check("an unknown provider is a 404, not a 500", unknownProvider.status === 404, `status ${unknownProvider.status}`);

const unknownModel = await chat("no-such-model-anywhere");
check("an unknown bare model is a 404, not a 500", unknownModel.status === 404, `status ${unknownModel.status}`);
const unknownBody: any = await unknownModel.clone().json().catch(() => null);
check(
  "the 404 says how to qualify the name",
  String(unknownBody?.error?.message).includes("provider/"),
  String(unknownBody?.error?.message).slice(0, 80)
);

const emptyModel = await chat("   ");
check("a blank model name is a 400", emptyModel.status === 400, `status ${emptyModel.status}`);

const emptyCombo = await chat("@");
check("a bare @ is a 400", emptyCombo.status === 400, `status ${emptyCombo.status}`);

check(
  "resolution failures are typed, not generic Errors",
  (() => {
    try {
      resolveDirectAll("notaprovider", "m");
      return false;
    } catch (e) {
      return e instanceof ModelResolutionError && (e as any).status === 404;
    }
  })()
);

// A combo is addressable without the @ sigil too, and wins over a provider model
// of the same name because the user created it here deliberately.
repos.createCombo({
  name: "gw-bare-combo", strategy: "fallback", models: ["custom/gw-chat"],
  // The store column is nullable; the type models the absent fields as optional
  // rather than `| null`, so the DB shape and the TS shape disagree here.
  judgeModel: null, stickyLimit: 1, tuning: null, weights: null, description: null,
} as any);
const comboBare = await chat("gw-bare-combo");
const comboBody: any = await comboBare.clone().json().catch(() => null);
check(
  "a combo resolves without the @ sigil",
  comboBare.status === 200 && comboBody?.choices?.[0]?.message?.content === "GATEWAY",
  `status ${comboBare.status}`
);

// ────────────────────────────────────────────────────────────────────────────────
// 6. GET /v1/models and /v1/models/:id
// ────────────────────────────────────────────────────────────────────────────────

const listRes = await app.request("/v1/models", {
  headers: { authorization: `Bearer ${apiKey}` },
});
const listBody: any = await listRes.json();
check("the model list includes a qualified connection model", listBody.data.some((m: any) => m.id === "custom/gw-chat"));
check("the model list includes combos", listBody.data.some((m: any) => m.id === "gw-bare-combo"));
check(
  "combos are listed without the @ sigil",
  !listBody.data.some((m: any) => m.id.startsWith("@")),
  JSON.stringify(listBody.data.map((m: any) => m.id))
);

// Model ids contain slashes; a plain :id param truncates at the first one.
const retrieve = await app.request("/v1/models/custom/gw-chat", {
  headers: { authorization: `Bearer ${apiKey}` },
});
const retrieveBody: any = await retrieve.clone().json().catch(() => null);
check(
  "a slashed model id can be retrieved",
  retrieve.status === 200 && retrieveBody?.id === "custom/gw-chat",
  `status ${retrieve.status} ${JSON.stringify(retrieveBody).slice(0, 60)}`
);

// Routable but not in the published catalogue, which lists the alias form only.
const retrieveBare = await app.request("/v1/models/gw-chat", {
  headers: { authorization: `Bearer ${apiKey}` },
});
check("a routable bare id is retrievable", retrieveBare.status === 200, `status ${retrieveBare.status}`);

const retrieveMissing = await app.request("/v1/models/definitely-not-a-model", {
  headers: { authorization: `Bearer ${apiKey}` },
});
check("an unknown model retrieve is a 404", retrieveMissing.status === 404, `status ${retrieveMissing.status}`);

/**
 * The listing is scoped to the calling key.
 *
 * An unscoped key may call anything, so it sees everything; a scoped key that
 * was handed the whole catalogue would offer its client models that all answer
 * 403. These assertions run against the same connections and combos the earlier
 * checks used, so "everything" is a known set: `custom/gw-chat`, the models on
 * `gw-other-box`, and the combos created above.
 */
const listFor = async (key: string): Promise<string[]> => {
  const res = await app.request("/v1/models", { headers: { authorization: `Bearer ${key}` } });
  const body: any = await res.json();
  return body.data.map((m: any) => m.id);
};

{
  const { key: comboOnly, apiKey: comboOnlyRow } = repos.createApiKey("gw-list-combo", {
    allowedCombos: ["gw-bare-combo"],
  });
  const ids = await listFor(comboOnly);
  check("a combo-scoped key lists only its combo", ids.length === 1 && ids[0] === "gw-bare-combo", JSON.stringify(ids));

  // A model is not merely hidden from the listing — asking for it by id is a
  // 404, the same answer a nonexistent model gets, so the listing and the
  // retrieve cannot disagree about what this key may reach.
  const unlisted = await app.request("/v1/models/custom/gw-chat", {
    headers: { authorization: `Bearer ${comboOnly}` },
  });
  check("a model outside the scope is a 404 retrieve", unlisted.status === 404, `status ${unlisted.status}`);
  // ...while the granted combo resolves, so the 404 above is scope and not a typo.
  // Asked by the bare id the listing advertises, which must retrieve.
  const ownBare = await app.request("/v1/models/gw-bare-combo", {
    headers: { authorization: `Bearer ${comboOnly}` },
  });
  check("the granted combo retrieves by its bare id", ownBare.status === 200, `status ${ownBare.status}`);
  // The legacy `@` spelling still resolves too, so older configs keep working.
  const ownCombo = await app.request("/v1/models/@gw-bare-combo", {
    headers: { authorization: `Bearer ${comboOnly}` },
  });
  check("the granted combo still retrieves by @ form", ownCombo.status === 200, `status ${ownCombo.status}`);
  repos.deleteApiKey(comboOnlyRow.id);
}

{
  const { key: modelOnly, apiKey: modelOnlyRow } = repos.createApiKey("gw-list-model", {
    allowedModels: ["custom/gw-chat"],
  });
  const ids = await listFor(modelOnly);
  check("a model-scoped key lists only that model", ids.length === 1 && ids[0] === "custom/gw-chat", JSON.stringify(ids));
  // Scope on models alone forbids combos outright, so none are advertised —
  // neither the combo name nor its `@` form may appear.
  check(
    "...and no combos at all",
    !ids.some((id) => id === "gw-bare-combo" || id.startsWith("@")),
    JSON.stringify(ids)
  );

  const bare = await app.request("/v1/models/gw-chat", {
    headers: { authorization: `Bearer ${modelOnly}` },
  });
  check("a bare spelling of the granted model retrieves", bare.status === 200, `status ${bare.status}`);
  repos.deleteApiKey(modelOnlyRow.id);
}

// ────────────────────────────────────────────────────────────────────────────────
// 7. Usage attribution
// ────────────────────────────────────────────────────────────────────────────────
// Every row above was written by a real request through the real route. Without
// the key on the row the log answers "what did brouter spend" but never "which
// app spent it", so a runaway script cannot be identified from the log at all.

const gwLogs = repos
  .getUsageLogs(1000)
  .filter((l) => l.connectionId === conn.id && !preRouteIds.has(l.id));
check("the gateway logged the requests it served", gwLogs.length > 0, `${gwLogs.length} row(s)`);
check(
  "every gateway row names the key that made it",
  gwLogs.length > 0 && gwLogs.every((l) => l.apiKeyId === keyRow.id),
  `${gwLogs.filter((l) => l.apiKeyId !== keyRow.id).length} unattributed`
);
check(
  "the key label is joined onto the row",
  gwLogs.every((l) => l.keyLabel === "gw-verify-key")
);
check(
  "a combo request records the combo it came through",
  gwLogs.some((l) => l.combo === "gw-bare-combo"),
  [...new Set(gwLogs.map((l) => l.combo))].join(", ")
);
check(
  "a direct request records no combo",
  gwLogs.some((l) => l.combo === null)
);

// ────────────────────────────────────────────────────────────────────────────────
// 7b. API key policy enforcement through the real route
// ────────────────────────────────────────────────────────────────────────────────
// The store decides enabled/expiry/limit; the gateway adds model+combo scope and
// maps each rejection to the right status. Drive them all through app.request so
// the middleware ordering (401 vs 429 vs 403) is what a real client would see.

async function chatWith(key: string, model: string): Promise<Response> {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
}

// A key scoped to a different model must be refused before the request is routed.
const { key: scopedKey, apiKey: scopedRow } = repos.createApiKey("gw-scoped", {
  allowedModels: ["custom/totally-different-model"],
});
const outOfScope = await chatWith(scopedKey, "custom/gw-chat");
check("a request outside a key's model scope is a 403", outOfScope.status === 403, `status ${outOfScope.status}`);
const scopeBody: any = await outOfScope.clone().json().catch(() => null);
check("the 403 is a permission_error", scopeBody?.error?.type === "permission_error", String(scopeBody?.error?.type));

/**
 * A key scoped to a model on a *prefixed* endpoint keeps that access.
 *
 * The scope picker offers `gw-prefixed/totally-different-model` — the address
 * the endpoint's own prefix produces — while the scope check built its
 * comparison from the registry alias, which for every compatible endpoint is
 * the bare word `custom`. So the two never matched and a key was refused
 * exactly the models it had been granted.
 */
{
  const prefixed = repos.createConnection({
    provider: "custom", label: "gw-prefixed", authType: "apikey",
    credentials: { apiKey: "no-auth" },
    baseUrl: "http://127.0.0.1:1/v1/chat/completions", // never reached
    endpointName: "Prefixed", modelPrefix: "gw-prefixed",
    proxyIds: [], proxyStrategy: "none", enabled: true,
    cooldownUntil: null, lastError: null, weight: 1, priority: 0,
    models: [
      { id: "totally-different-model", name: "totally-different-model" },
      { id: "ungranted-model", name: "ungranted-model" },
    ],
  });

  const { key: prefixedKey, apiKey: prefixedRow } = repos.createApiKey("gw-prefixed-scoped", {
    allowedModels: ["gw-prefixed/totally-different-model"],
  });
  const viaPrefix = await chatWith(prefixedKey, "gw-prefixed/totally-different-model");
  check("a key scoped to a prefixed address is allowed it", viaPrefix.status !== 403, `status ${viaPrefix.status}`);

  /**
   * And the scope still excludes the rest.
   *
   * The second model is one the endpoint *does* serve, so resolution succeeds
   * and the scope gate is what answers — a model it does not serve would be a
   * 404 from resolution instead, which tests a different rule.
   */
  const otherModel = await chatWith(prefixedKey, "gw-prefixed/ungranted-model");
  check("but not a model it was not granted", otherModel.status === 403, `status ${otherModel.status}`);

  repos.deleteApiKey(prefixedRow.id);
  repos.deleteConnection(prefixed.id);
}

// The same key reaching a model it is scoped to still works.
const inScope = await chatWith(scopedKey, "custom/totally-different-model");
// gw-other-box serves that model but points at an unreachable box, so any
// non-403 status proves the scope gate let it through to routing.
check("a request inside the model scope passes the scope gate", inScope.status !== 403, `status ${inScope.status}`);

// A key scoped to a combo may use that combo, but not a bare model.
const { key: comboKey, apiKey: comboRow } = repos.createApiKey("gw-combo-scoped", {
  allowedCombos: ["gw-bare-combo"],
});
const comboAllowed = await chatWith(comboKey, "@gw-bare-combo");
check("a combo-scoped key may use its combo", comboAllowed.status === 200, `status ${comboAllowed.status}`);
const comboDenied = await chatWith(comboKey, "custom/gw-chat");
check("a combo-scoped key may not use a bare model", comboDenied.status === 403, `status ${comboDenied.status}`);

// A disabled key is a 401 before any routing.
const { key: offKey, apiKey: offRow } = repos.createApiKey("gw-disabled");
repos.updateApiKey(offRow.id, { enabled: false });
const offRes = await chatWith(offKey, "custom/gw-chat");
check("a disabled key is a 401", offRes.status === 401, `status ${offRes.status}`);

// A request-limited key returns 429 once its allowance is spent.
const { key: limitKey, apiKey: limitRow } = repos.createApiKey("gw-req-limit", { requestLimit: 1 });
const firstReq = await chatWith(limitKey, "custom/gw-chat");
check("the first request under the cap succeeds", firstReq.status === 200, `status ${firstReq.status}`);
const secondReq = await chatWith(limitKey, "custom/gw-chat");
check("the request past the cap is a 429", secondReq.status === 429, `status ${secondReq.status}`);
const limitBody: any = await secondReq.clone().json().catch(() => null);
check("the 429 is a rate_limit_error", limitBody?.error?.type === "rate_limit_error", String(limitBody?.error?.type));

repos.deleteApiKey(scopedRow.id);
repos.deleteApiKey(comboRow.id);
repos.deleteApiKey(offRow.id);
repos.deleteApiKey(limitRow.id);

// ────────────────────────────────────────────────────────────────────────────────
// 8. OAuth redirect URI
// ────────────────────────────────────────────────────────────────────────────────
// A wildcard bind address must not end up in a URL handed to a browser.

const { redirectUriFor } = await import("../src/services/oauthService.js");
const { config } = await import("../src/config.js");
const realHost = config.HOST;
const realPublic = config.PUBLIC_URL;

(config as any).HOST = "0.0.0.0";
(config as any).PUBLIC_URL = "";
const wildcard = redirectUriFor();
check(
  "a 0.0.0.0 bind yields a browsable redirect",
  !wildcard.includes("0.0.0.0") && wildcard.startsWith("http://127.0.0.1:"),
  wildcard
);

(config as any).HOST = "::";
check("an IPv6 wildcard bind also yields loopback", !redirectUriFor().includes("::"), redirectUriFor());

(config as any).PUBLIC_URL = "https://router.example.com/";
check(
  "PUBLIC_URL wins and its trailing slash is not doubled",
  redirectUriFor() === "https://router.example.com/api/oauth/callback",
  redirectUriFor()
);

(config as any).HOST = realHost;
(config as any).PUBLIC_URL = realPublic;

// ────────────────────────────────────────────────────────────────────────────────

repos.deleteConnection(conn.id);
repos.deleteConnection(other.id);
repos.deleteConnection(unscanned.id);
repos.deleteCombo("gw-bare-combo");
repos.deleteApiKey(keyRow.id);

console.log("");
console.log(`${pass} passing, ${fail} failing`);

/**
 * Shut down without process.exit().
 *
 * Calling exit() while the fake upstream is still closing and stdout has
 * unflushed writes aborts inside libuv ("!(handle->flags & UV_HANDLE_CLOSING)")
 * — which only shows up when stdout is a pipe, i.e. under verify-all. Releasing
 * the handles and letting Node exit on its own keeps the real exit code.
 */
await new Promise<void>((resolve) => upstream.close(() => resolve()));
(await import("../src/store/db.js")).closeDb();
process.exitCode = fail > 0 ? 1 : 0;
