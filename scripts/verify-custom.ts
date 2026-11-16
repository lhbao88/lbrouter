/**
 * Stands up a fake OpenAI-compatible server (what Ollama / vLLM / LM Studio
 * look like on the wire) and checks the whole custom-endpoint path: creation,
 * URL normalisation, model discovery against the override, a real chat
 * completion, and that the override cannot leak onto a real provider.
 */
import { createServer } from "node:http";
import {
  createConnection,
  deleteConnection,
  getAllConnections,
  getUsageLogs,
  createProxy,
  deleteProxy,
  getAllProxies,
} from "../src/store/repos.js";
import { testConnection, discoverModels } from "../src/services/connectionTest.js";
import { resolveDirectAll } from "../src/strategies/resolve.js";
import { executeFallback } from "../src/strategies/fallback.js";
import { getEffectiveSettings, updateSetting } from "../src/settings.js";

function check(name: string, pass: boolean, extra = "") {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!pass) process.exitCode = 1;
}

const seen: string[] = [];
const chatBodies: any[] = [];
const responseBodies: any[] = [];
/**
 * The headers each request actually arrived with, in order.
 *
 * An endpoint's configured headers are the only way a server-specific gate can
 * be satisfied, so the assertion has to be made on the wire, not on the stored
 * row: a map that is saved and never sent fixes nothing.
 */
const seenHeaders: Array<Record<string, any>> = [];
const server = createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  seenHeaders.push({ ...req.headers });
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

  if (req.url?.endsWith("/responses")) {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      responseBodies.push(body);
      // The Responses API streams typed events; answer the non-streaming probe
      // with the output-item shape and the streaming probe with `response.completed`.
      if (body.stream) {
        res.setHeader("Content-Type", "text/event-stream");
        res.end([
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "OK from responses" })}`,
          `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_local", model: body.model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK from responses" }] }], usage: { input_tokens: 4, output_tokens: 3 } } })}`,
          "",
        ].join("\n\n"));
        return;
      }
      res.end(
        JSON.stringify({
          id: "resp_local",
          object: "response",
          status: "completed",
          model: body.model,
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK from responses" }] },
          ],
          usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
        })
      );
    });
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
      // A gateway that fails without saying anything, which is what a bare
      // `HTTP 500` input looks like from the router's side.
      if (body.messages?.[0]?.content === "bare 500") {
        res.statusCode = 500;
        res.end();
        return;
      }
      // A failure body that is not JSON at all.
      if (body.messages?.[0]?.content === "html 502") {
        res.statusCode = 502;
        res.setHeader("Content-Type", "text/html");
        res.end("<html><body>502 Bad Gateway</body></html>");
        return;
      }
      // Accepts the request and never answers, so the client's own deadline is
      // the only thing that can end it.
      if (body.messages?.[0]?.content === "hang") {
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
const madeProxies: string[] = [];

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
  check("with no request headers by default", Object.keys(conn.headers).length === 0, JSON.stringify(conn.headers));

  /**
   * ── an endpoint's own headers reach the wire ──
   *
   * The relay these exist for admits only a caller it recognises as a coding
   * client, and sends undici's `node` User-Agent otherwise — so the assertion
   * that matters is the request the server actually received.
   */
  const gated = createConnection({
    provider: "custom",
    label: "verify-custom-gated",
    authType: "apikey",
    credentials: { apiKey: "no-auth" },
    baseUrl: `${root}/v1/chat/completions`,
    headers: { "User-Agent": "codex_cli_rs/0.1", "x-gate": "yes" },
    models: [{ id: "llama3.2:3b", name: "Llama 3.2" }],
  });
  made.push(gated.id);
  check("a connection stores the headers it was given", gated.headers["x-gate"] === "yes", JSON.stringify(gated.headers));

  seen.length = 0;
  seenHeaders.length = 0;
  const gatedTest = await testConnection(gated, "llama3.2:3b");
  check("a gated connection still tests OK", gatedTest.success === true, gatedTest.error ?? `status ${gatedTest.status}`);
  check(
    "the probe carries the endpoint's User-Agent",
    seenHeaders.some((h) => h["user-agent"] === "codex_cli_rs/0.1"),
    JSON.stringify(seenHeaders.map((h) => h["user-agent"]))
  );
  check(
    "the probe carries the endpoint's other header",
    seenHeaders.some((h) => h["x-gate"] === "yes"),
    JSON.stringify(seenHeaders.map((h) => h["x-gate"]))
  );

  seenHeaders.length = 0;
  await discoverModels(gated);
  check(
    "the model scan carries them too",
    seenHeaders.some((h) => h["user-agent"] === "codex_cli_rs/0.1" && h["x-gate"] === "yes"),
    JSON.stringify(seenHeaders.map((h) => [h["user-agent"], h["x-gate"]]))
  );

  const gatedTargets = resolveDirectAll("custom", "llama3.2:3b").filter((t) => t.connection.id === gated.id);
  seenHeaders.length = 0;
  await executeFallback(
    gatedTargets,
    { model: "llama3.2:3b", messages: [{ role: "user", content: "hi" }] },
    "openai"
  );
  check(
    "a routed turn carries them",
    seenHeaders.some((h) => h["user-agent"] === "codex_cli_rs/0.1" && h["x-gate"] === "yes"),
    JSON.stringify(seenHeaders.map((h) => [h["user-agent"], h["x-gate"]]))
  );
  deleteConnection(gated.id);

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

  /**
   * A compatible endpoint given a prefix that is also a registry id.
   *
   * `modelscope` is a registry provider, but a connection can store
   * `provider: "custom"` with `modelPrefix: "modelscope"`. The registry branch
   * of `resolveDirectAll` used to ask only `getConnectionsByProvider`, which
   * files that connection under `custom`, so the model resolved to nothing and a
   * combo member silently vanished. It must be found via its own prefix too.
   */
  {
    const shadow = createConnection({
      provider: "custom", label: "shadow-modelscope", authType: "apikey",
      credentials: { apiKey: "k" },
      baseUrl: `${root}/v1/chat/completions`, endpointName: "ModelScope",
      modelPrefix: "modelscope", models: [{ id: "llama3.2:3b", name: "L" }],
    });
    const shadowPool = resolveDirectAll("modelscope", "llama3.2:3b");
    check(
      "a custom endpoint whose prefix is a registry id still resolves",
      shadowPool.some((t) => t.connection.id === shadow.id),
      `${shadowPool.length} in pool`
    );
    deleteConnection(shadow.id);
  }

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

  /**
   * ── what a failed request says in the usage log ──
   *
   * The Usage tab is where an operator finds out why a provider is failing, and
   * two of these rows used to be unreadable: a bare `500` on a body the upstream
   * left empty was logged as "Internal Server Error" — which reads as something
   * brouter did, since that is the phrase a server uses about itself — and a
   * transport failure was logged as undici's "fetch failed", which is four words
   * that describe no failure in particular.
   */
  const say = async (content: string): Promise<string> => {
    const before = getUsageLogs(1)[0]?.id;
    await executeFallback(
      target ? [target] : [],
      { model: "llama3.2:3b", messages: [{ role: "user", content }] },
      "openai"
    ).catch(() => {
      // A failure is the point of this section; the log is what is read.
    });
    // Read straight away, and by id: the id is assigned with a random suffix
    // rather than a counter, so rows written in the same millisecond still sort
    // in insertion order and the first new one is this request's.
    const latest = getUsageLogs(5).find((row) => row.id !== before);
    return latest?.error ?? "";
  };

  const bare = await say("bare 500");
  check("an empty failure body is not blamed on brouter", !/internal server error/i.test(bare), bare);
  check("it reports the status instead", /HTTP 500/.test(bare), bare);

  const html = await say("html 502");
  check("a non-JSON body is kept, not discarded", /502 Bad Gateway/.test(html), html);

  /**
   * ── a transport failure names the hop that failed ──
   *
   * "fetch failed" is undici's message for a refused connection, a DNS miss and
   * a connect timeout alike, and it does not say whether the provider or the
   * proxy was the one that was unreachable — the single most useful fact about
   * the failure.
   *
   * The two connections are built by hand rather than through the API, so this
   * script still owns every fixture it deletes. A connection created through
   * `/api/connections` with a proxy attached gets its agent registered in the
   * process-wide dispatcher cache, and `deleteProxy` does not close it — a live
   * ProxyAgent outlives the fixture and aborts the script on exit. The stored
   * proxy row is still real, which is the part under test.
   */
  for (const p of getAllProxies()) if (p.name?.startsWith("verify-custom-proxy")) deleteProxy(p.id);
  const deadProxy = createProxy({
    name: "verify-custom-proxy",
    url: "http://127.0.0.1:1",
    type: "http",
    strictProxy: true,
  });
  madeProxies.push(deadProxy.id);

  const throughProxy = createConnection({
    provider: "custom",
    label: "verify-custom-proxied",
    authType: "apikey",
    credentials: { apiKey: "no-auth" },
    baseUrl: `${root}/v1/chat/completions`,
    models: [{ id: "llama3.2:3b", name: "Llama 3.2" }],
    proxyIds: [deadProxy.id],
  });
  made.push(throughProxy.id);

  const proxiedTarget = resolveDirectAll("custom", "llama3.2:3b").find(
    (t) => t.connection.id === throughProxy.id
  );
  const beforeProxy = getUsageLogs(1)[0]?.id;
  await executeFallback(
    proxiedTarget ? [proxiedTarget] : [],
    { model: "llama3.2:3b", messages: [{ role: "user", content: "hi" }] },
    "openai"
  ).catch(() => {});
  const proxyError = getUsageLogs(5).find((row) => row.id !== beforeProxy)?.error ?? "";
  check("the proxied request failed", proxyError !== "", proxyError || "(no new log row)");
  check("a proxied transport failure names the proxy", /proxy http:\/\/127\.0\.0\.1:1/i.test(proxyError), proxyError);
  check("and says why the proxy failed", /econnrefused|refused/i.test(proxyError), proxyError);

  /**
   * The deadline is the same story from the other direction: "Request timed
   * out" says nothing about which hop went quiet. It is read off the error's
   * *name*, so wrapping the failure must not erase it.
   *
   * 5 s is the setting's declared minimum — the shortest deadline the API will
   * accept, and the server here accepts the request and never answers.
   */
  const previousRequestTimeout = getEffectiveSettings().requestTimeoutMs;
  /**
   * `updateSetting`, not `setSetting`: the latter writes the row but leaves the
   * five-second settings cache in place, so the executor kept the 300 s default
   * and the request below hung for the full five minutes. `updateSetting` is
   * also the writer the admin API uses, so the test now exercises the real path.
   */
  updateSetting("requestTimeoutMs", 5_000);

  const hungAt = Date.now();
  const hungError = await say("hang");
  const hungFor = Date.now() - hungAt;
  updateSetting("requestTimeoutMs", previousRequestTimeout);

  check("a hung upstream is given up on", hungFor < 20_000, `${hungFor}ms`);
  // The fallback layer maps every TimeoutError to this one phrase on purpose —
  // the connection test and the dashboard both key off it — so the hop name the
  // executor put in the message is deliberately dropped here. Wrapping the error
  // must still preserve the *name* that triggers this mapping.
  check("the timeout still reads as a timeout", /request timed out/i.test(hungError), hungError);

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

  /**
   * ── request headers through the API, and inheritance ──
   *
   * The quirk belongs to the server, so a second key on the same URL inherits
   * the headers the first gave — the same rule the endpoint's name and prefix
   * follow. A fixed provider never accepts them at all.
   */
  const headerKey = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      provider: "custom",
      label: "verify-custom-headers",
      baseUrl: `${root}/v1/chat/completions`,
      credentials: { apiKey: "k" },
      headers: { "User-Agent": "codex_cli_rs/0.1" },
    }),
  });
  const headerKeyBody: any = await headerKey.json();
  if (headerKeyBody.id) made.push(headerKeyBody.id);
  check("API accepts endpoint headers", headerKey.status === 201 && headerKeyBody.headers?.["User-Agent"] === "codex_cli_rs/0.1", `HTTP ${headerKey.status} ${JSON.stringify(headerKeyBody.headers)}`);

  const inheritKey = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "custom", label: "verify-custom-inherit", baseUrl: `${root}/v1/chat/completions`, credentials: { apiKey: "k2" } }),
  });
  const inheritBody: any = await inheritKey.json();
  if (inheritBody.id) made.push(inheritBody.id);
  check("a second key inherits the endpoint's headers", inheritBody.headers?.["User-Agent"] === "codex_cli_rs/0.1", JSON.stringify(inheritBody.headers));

  const fixedProviderHeaders = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "groq", credentials: { apiKey: "k" }, headers: { "x-any": "1" } }),
  });
  check("a fixed provider refuses request headers", fixedProviderHeaders.status === 400, `HTTP ${fixedProviderHeaders.status}`);

  const anthropicCompatible = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "custom-anthropic", label: "verify-custom-anthropic", baseUrl: root }),
  });
  const anthropicCompatibleBody: any = await anthropicCompatible.json();
  if (anthropicCompatibleBody.id) made.push(anthropicCompatibleBody.id);
  check("API accepts an Anthropic-compatible connection", anthropicCompatible.status === 201, `HTTP ${anthropicCompatible.status} ${JSON.stringify(anthropicCompatibleBody).slice(0, 120)}`);
  check("API completes the Messages path", anthropicCompatibleBody.baseUrl === `${root}/v1/messages`, String(anthropicCompatibleBody.baseUrl));

  /**
   * The Responses-compatible endpoint: some gateways expose only
   * `POST /v1/responses`, so a chat-completions connection to them 400s on
   * every request. It is a third compatible entry, with the same endpoint
   * rules and a different completed path.
   */
  const responsesCompatible = await app.request("/api/connections", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ provider: "custom-responses", label: "verify-custom-responses", baseUrl: root }),
  });
  const responsesCompatibleBody: any = await responsesCompatible.json();
  if (responsesCompatibleBody.id) made.push(responsesCompatibleBody.id);
  check("API accepts a Responses-compatible connection", responsesCompatible.status === 201, `HTTP ${responsesCompatible.status} ${JSON.stringify(responsesCompatibleBody).slice(0, 120)}`);
  check("API completes the Responses path", responsesCompatibleBody.baseUrl === `${root}/v1/responses`, String(responsesCompatibleBody.baseUrl));
  check("Responses endpoint gets its own prefix", Boolean(responsesCompatibleBody.modelPrefix), String(responsesCompatibleBody.modelPrefix));

  if (responsesCompatibleBody.id) {
    // A real completion routed through the Responses upstream, translated from
    // the OpenAI-chat shape a client sends. A connection with no catalogue is
    // still a candidate (it cannot be proven to lack the model), so the
    // prefix resolves without a scan here.
    const respConn = getAllConnections().find((c) => c.id === responsesCompatibleBody.id)!;
    const respTargets = resolveDirectAll(respConn.modelPrefix!, "any-model");
    seen.length = 0;
    const respResult = await executeFallback(
      respTargets,
      { model: "any-model", messages: [{ role: "user", content: "hi" }] },
      "openai"
    );
    const respPayload: any = await respResult.response.json().catch(() => null);
    check("Responses-compatible connection routes a chat request", respPayload?.choices?.[0]?.message?.content === "OK from responses", JSON.stringify(respPayload).slice(0, 160));
    check("...and the upstream saw the Responses body", responseBodies.length > 0 && Array.isArray(responseBodies.at(-1)?.input), JSON.stringify(responseBodies.at(-1)).slice(0, 120));
    check("...at the Responses path", seen.some((s) => s.includes("/responses")), seen.join(", "));

    // Scan derives /models from the /responses path, and the connection probe
    // speaks the Responses dialect rather than a chat-completions body.
    seen.length = 0;
    const respScan = await discoverModels(respConn);
    check("Responses endpoint scans its models", respScan.source === "provider", `${respScan.source} ${respScan.error ?? ""}`);
    check("...at the derived models path", seen.some((s) => s.includes("/v1/models")), seen.join(", "));
    const respProbe = await testConnection(respConn, "llama3.2:3b");
    check("Responses endpoint passes a connection test", respProbe.success === true, respProbe.error ?? `status ${respProbe.status}`);
    check("...with a Responses-shaped probe", Array.isArray(responseBodies.at(-1)?.input), JSON.stringify(responseBodies.at(-1)).slice(0, 100));
  }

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
  for (const id of madeProxies) deleteProxy(id);

  /**
   * Every handle has to go before the process does.
   *
   * The failing-proxy check leaves a ProxyAgent in the module-level dispatcher
   * cache, the request that hangs leaves its socket open on both ends, and the
   * imported app leaves listeners. Node's stdout to a pipe is asynchronous on
   * Windows, so an abrupt exit both aborts on a closing handle and truncates the
   * results written just before it — the run looks like it died mid-script.
   */
  const { clearDispatchers } = await import("../src/net/dispatchers.js");
  const { getGlobalDispatcher } = await import("undici");
  clearDispatchers();
  await getGlobalDispatcher().close().catch(() => {});
  server.closeAllConnections?.();
  server.close();
  console.log("\ndone");
  // The imported app opens listeners; nothing else to wait for.
  process.exit(process.exitCode ?? 0);
}
