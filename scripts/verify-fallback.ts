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
import { resetExhausted } from "../src/strategies/comboMemory.js";
import {
  applyParamRepair,
  applyRememberedRepairs,
  planParamRepair,
  rememberParamRepair,
  resetParamRepairs,
} from "../src/strategies/paramRecovery.js";

// ── fake upstream ──────────────────────────────────────────────────────────

let mode: "ok" | "429" | "500" | "401" | "403" | "410" | "404" | "400-model" | "400-body" | "400-context" | "402-pass" | "429-then-ok" | "sse-mislabeled" | "sse-truncated" | "sse-silent" | "empty-200" | "200-error" = "ok";
const hits: string[] = [];
/** Every model the fake upstream was asked for, in order. */
const askedModels: string[] = [];
/**
 * Every request body the fake upstream received, in order.
 *
 * Needed for the repairs that rewrite a body (`rename`, `json-schema`): those
 * are only proven by what actually went on the wire, which `hits`/`askedModels`
 * never captured.
 */
const seenBodies: any[] = [];

const server = createServer((req, res) => {
  const auth = String(req.headers.authorization || "");
  hits.push(auth.replace("Bearer ", ""));
  const attempt = hits.length;

  const body: any[] = [];
  req.on("data", (c) => body.push(c));
  req.on("end", () => {
    const payload = JSON.parse(Buffer.concat(body).toString() || "{}");
    askedModels.push(payload.model);
    seenBodies.push(payload);

    // An exhausted pass for one specific member, leaving the other members to
    // answer normally. Used by the combo-memory cases below.
    if (payload.model === "model-pass-exhausted") {
      res.writeHead(402, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Your Pass allowance for this period is used up" } }));
    }
    // A 429 that is really an empty wallet, not a rate limit — modeled on
    // ModelScope answering "insufficient balance".
    if (payload.model === "model-quota-429") {
      res.writeHead(429, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "insufficient balance" } }));
    }
    // A 400 from the request asking for more output tokens than THIS model
    // allows — a property of the model, not the request.
    if (payload.model === "model-token-cap") {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "payload validation: max_completion_tokens is limited to 32768 for this model" } }));
    }

    /**
     * A gateway that refuses one *parameter* rather than the request — the two
     * shapes an Anthropic-shaped model on a Pydantic/FastAPI server produces.
     *
     * Modelled as a rule on the body, not a mode, because that is what makes
     * the recovery testable end to end: the first attempt is refused, the
     * retry (without the field) is answered, and the *next* request must
     * already leave the field out.
     */
    if (payload.model === "model-temp-deprecated" && payload.temperature !== undefined) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "`temperature` is deprecated for this model." } }));
    }
    /**
     * Both a token-cap refusal AND a temperature refusal on the same model, each
     * checked under its own field — the reported Runware cascade. A client sends
     * `max_tokens` + `temperature`; the upstream refuses one, the retry then
     * refuses the other. The repair has to apply both before the request can be
     * served, which a one-repair-per-attempt loop could not.
     *
     * Temperature checked FIRST so a body carrying both is answered about the
     * cap first (the order does not matter for the fix; it only makes the
     * request count deterministic).
     */
    if (payload.model === "model-cap-and-temp" && payload.max_tokens !== undefined) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: {
            message:
              "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
          },
        })
      );
    }
    if (payload.model === "model-cap-and-temp" && payload.temperature !== undefined) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: {
            message:
              "Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.",
          },
        })
      );
    }
    /**
     * A GPT-5-family endpoint that refuses the legacy `max_tokens` cap and names
     * the spelling it wants — the reported Runware failure. Refused only while
     * `max_tokens` is present, so the retry (with `max_completion_tokens`) is
     * answered and the *next* request must already omit the old name.
     */
    if (payload.model === "model-max-tokens-renamed" && payload.max_tokens !== undefined) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: {
            message:
              "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
          },
        })
      );
    }
    /**
     * The rename is planned, but the retry under the new name fails too. Always
     * refuses with the same message, so attempt 1 earns the rename and attempt 2
     * (now `max_completion_tokens`) still fails — proving a rename is only
     * remembered once it has actually served a request.
     */
    if (payload.model === "model-max-tokens-poisoned") {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: {
            message:
              "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
          },
        })
      );
    }
    /**
     * The same field, but the complaint is about the *value*. Note the wording
     * deliberately contains "unsupported" as well as "must be between": a
     * refusal-word match alone would repair this one, dropping the caller's
     * value and quietly sampling at the endpoint's default instead. It must
     * reach the caller.
     */
    if (payload.model === "model-temp-range" && (payload.temperature > 2 || payload.temperature < 0)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "unsupported temperature value: temperature must be between 0 and 2" } }));
    }
    /**
     * The same refusal, but as a 422 — Pydantic v2's `ValidationError`, which is
     * what FastAPI (the usual host for an Anthropic-shaped model) answers a body
     * validation failure with. Recovery must cover both statuses or it fixes
     * half the deployments and silently not the other half.
     */
    if (
      payload.model === "model-json-schema-only" &&
      payload.response_format?.type === "json_object"
    ) {
      res.writeHead(422, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "response_format.type: Input should be 'json_schema'" } }));
    }

    /**
     * A Pydantic model where `json_schema.strict` is a required member — the
     * exact rejection "response_format.json_schema.strict: Field required".
     *
     * The caller here already sends a *schema of their own*, which is what makes
     * this case different from the one above: the repair must fill in `strict`
     * and leave their schema untouched, not replace it with a permissive one.
     */
    if (payload.model === "model-schema-strict-required") {
      const js = payload.response_format?.json_schema;
      if (payload.response_format?.type !== "json_schema" || !js || js.strict === undefined) {
        res.writeHead(422, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            detail: [
              {
                type: "missing",
                loc: ["body", "response_format", "json_schema", "strict"],
                msg: "Field required",
              },
            ],
          })
        );
      }
    }

    /**
     * A gateway that demands `strict: true` and rejects `strict: false` — the
     * reported "response_format.json_schema.strict: Input should be True". This
     * is *not* a missing member: `strict` is present, just wrong. An earlier
     * pass may have filled `false` (the OpenAI default), and the flip to `true`
     * must still happen.
     */
    if (payload.model === "model-schema-strict-true") {
      const js = payload.response_format?.json_schema;
      if (payload.response_format?.type !== "json_schema" || !js || js.strict !== true) {
        res.writeHead(422, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            detail: [
              { type: "literal_error", loc: ["body", "response_format", "json_schema", "strict"], msg: "Input should be True" },
            ],
          })
        );
      }
    }
    /**
     * The same endpoint, but it reports the two failures *in sequence*: first
     * "strict: Field required" (absent), then — once the repair fills `false` —
     * "Input should be True". Both are about the same member, so they must not
     * collapse to one repair key or the loop quits after the fill.
     */
    if (payload.model === "model-schema-strict-cascade") {
      const js = payload.response_format?.json_schema;
      if (payload.response_format?.type !== "json_schema" || !js || js.strict === undefined) {
        res.writeHead(422, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            detail: [{ type: "missing", loc: ["body", "response_format", "json_schema", "strict"], msg: "Field required" }],
          })
        );
      }
      if (js.strict !== true) {
        res.writeHead(422, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            detail: [{ type: "literal_error", loc: ["body", "response_format", "json_schema", "strict"], msg: "Input should be True" }],
          })
        );
      }
    }

    /**
     * A gateway that requires *both* `strict` and `name` on the schema entry —
     * reported together in one validation error. Filling only the first member
     * (which `missingSchemaDetail` does per pass) then quitting leaves the second
     * missing, so the request fails once and succeeds only when the client
     * retries. The repair must come back for the second member.
     */
    if (payload.model === "model-schema-two-members") {
      const js = payload.response_format?.json_schema;
      const missing: any[] = [];
      if (payload.response_format?.type !== "json_schema" || !js) {
        missing.push({ type: "missing", loc: ["body", "response_format"], msg: "Field required" });
      } else {
        if (js.strict === undefined) missing.push({ type: "missing", loc: ["body", "response_format", "json_schema", "strict"], msg: "Field required" });
        if (js.name === undefined) missing.push({ type: "missing", loc: ["body", "response_format", "json_schema", "name"], msg: "Field required" });
      }
      if (missing.length) {
        res.writeHead(422, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ detail: missing }));
      }
    }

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
    // A 403 about the MODEL, not the key: a valid credential the account's tier
    // does not let use this particular model.
    if (mode === "403") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: `You do not have access to model ${payload.model}` } }));
    }
    // 410 Gone: the model was retired upstream, permanently.
    if (mode === "410") {
      res.writeHead(410, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: `The model ${payload.model} has reached its end of life and is no longer available` } }));
    }
    if (mode === "404") {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: `The model ${payload.model} does not exist` } }));
    }
    // A 400 that names the model — some gateways report a missing model this way
    // instead of with a 404.
    if (mode === "400-model") {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: `model ${payload.model} is not supported` } }));
    }
    // A 400 about the request itself, which is identical on every member.
    // A 402 whose body says the account's pass is used up — not a dead model,
    // just no room this period. Distinct from a bare 402 (a gateway hiccup).
    if (mode === "402-pass") {
      res.writeHead(402, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Your Pass allowance for this period is used up, and your account is set not to spend wallet balance beyond it." } }));
    }
    if (mode === "400-body") {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Invalid request content: a tool_choice was set but no tools were specified." } }));
    }
    // A 400 saying the prompt is too long for THIS model. Distinct from a body
    // error: context windows differ per member, so a combo should try the next.
    if (mode === "400-context") {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "This model's maximum context length is 270000 tokens. However, your request resulted in 630421 tokens. Please reduce the length of the messages." } }));
    }

    // Headers at once, then nothing: the "slow model" that shows up in the
    // usage log as a client abort (499) minutes later, with the real cause —
    // the upstream never started — nowhere in the row. Checked before the other
    // stream modes, which all answer or die quickly.
    if (mode === "sse-silent") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      return; // never writes a frame; dies with the connection
    }

    // A stream that dies after answering 200 and sending one delta — a provider
    // that goes quiet, a reset socket, an over-long turn cut at the gateway.
    // Checked before the healthy stream below, which answers every stream.
    if (mode === "sse-truncated") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
      return setTimeout(() => res.destroy(), 20);
    }

    if (payload.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }

    // A non-streaming request answered with an SSE body — but mislabeled as
    // JSON (or with no content-type). Reading it with .json() throws
    // "Unexpected token 'e', \"event: res\"...". This is what a Codex-style
    // upstream reached through a combo produced.
    if (mode === "sse-mislabeled") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 1 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }

    // A 200 with an empty body — some compatible providers do this. .json()
    // throws; it must be treated as a failed target, not demote a healthy key.
    if (mode === "empty-200") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("");
    }

    // A 200 whose body is an error object with no choices — aggregators
    // (OpenRouter) do this instead of a non-2xx status.
    if (mode === "200-error") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "no available model provider" } }));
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

  /**
   * 1b. A prefixed endpoint's request is logged under its own address.
   *
   * Every compatible endpoint shares the registry id `custom`, so a log built
   * from `target.provider` recorded `custom/deepseek-ai/deepseek-v4.1-flash`
   * for a model the caller had asked for as
   * `thehive/deepseek-ai/deepseek-v4.1-flash` — and the Usage tab's "By
   * provider" and "By model" panels merged every gateway into one row.
   */
  {
    hits.length = 0;
    clearUsageLogs();
    mode = "ok";

    const hive = createConnection({
      provider: "custom", label: "thehive", authType: "apikey",
      credentials: { apiKey: "hive-key" },
      baseUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
      endpointName: "TheHive", modelPrefix: "thehive",
      proxyIds: [], proxyStrategy: "none", enabled: true,
      cooldownUntil: null, lastError: null, weight: 1, priority: 0,
      models: [{ id: "deepseek-ai/deepseek-v4.1-flash", name: "deepseek-ai/deepseek-v4.1-flash" }],
    });

    const hiveTargets = resolveDirectAll("thehive", "deepseek-ai/deepseek-v4.1-flash", "priority");
    await executeFallback(hiveTargets, { ...body, model: "deepseek-ai/deepseek-v4.1-flash" });

    const row = getUsageLogs(1)[0];
    check("a prefixed request logs the address it used", row?.model === "thehive/deepseek-ai/deepseek-v4.1-flash", String(row?.model));
    check("and groups under the prefix, not the registry id", row?.provider === "thehive", String(row?.provider));

    deleteConnection(hive.id);
    clearUsageLogs();
  }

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

  /**
   * ── An upstream that never starts falls back, instead of waiting to die ────
   *
   * The 499 rows in the usage log with a two-minute latency were mostly this:
   * the first account answered `200 text/event-stream` and then sent nothing, so
   * the caller waited until it gave up. The stream-start deadline now covers the
   * first event, so the request moves to the next key instead.
   */
  {
    const { updateSetting, getEffectiveSettings } = await import("../src/settings.js");
    const previous = getEffectiveSettings().streamTimeoutMs;
    // The minimum the setting allows; two silent keys then cost 10s.
    // Write through updateSetting, which drops the settings cache — a raw
    // repos.setSetting leaves the first attempt reading the old 120s timeout.
    updateSetting("streamTimeoutMs", 5_000);
    try {
      hits.length = 0;
      clearUsageLogs();
      mode = "sse-silent";
      /**
       * Reset the model list too, not just the connection. A prior block can leave
       * the shared model disabled — a run of timeouts now trips per-model
       * auto-disable — and this case needs both keys to be attempted.
       */
      reset(first.id, { cooldownUntil: null, lastError: null, models: [{ id: "llama-3.3-70b-versatile", name: "L" }] });
      reset(second.id, { cooldownUntil: null, lastError: null, models: [{ id: "llama-3.3-70b-versatile", name: "L" }] });
      const started = Date.now();
      let silentError: any = null;
      try {
        await executeFallback(targets(), { ...body, stream: true });
      } catch (error) {
        silentError = error;
      }
      const took = Date.now() - started;
      // Two keys, each abandoned at the deadline — not one wait of many minutes
      // ending in a client abort.
      check("a stream that never starts fails at the deadline", took < 14_000, `${took}ms`);
      check(
        "...on every target, rather than waiting out the caller",
        /Request timed out/.test(silentError?.message ?? ""),
        String(silentError?.message).replace(/\n/g, " | ")
      );
      check("...having tried the next key", hits.length === 2, `${hits.length} calls`);
      const lastRow = getUsageLogs(1)[0];
      check("...each attempt logged as a timeout, not a client abort", lastRow?.status === 0 && /timed out/i.test(lastRow?.error ?? ""), `${lastRow?.status} ${lastRow?.error}`);
    } finally {
      updateSetting("streamTimeoutMs", previous);
      mode = "ok";
    }
    // Let the failure writes from the case above settle before the next one
    // reads a connection's health as its baseline.
    await new Promise((r) => setTimeout(r, 100));
  }

  // ── a client that hangs up mid-stream must not be blamed on the upstream ──
  // Otherwise pressing stop in an IDE damps the connection's balancing weight.
  hits.length = 0;
  clearUsageLogs();
  reset(first.id, { cooldownUntil: null, lastError: null });
  /**
   * The silent-stream case above failed this key, and its success's own *success*
   * clears the streak — so the baseline has to be read after the same success,
   * not before it. One full streamed call to settle the count, then the abort.
   */
  await (await executeFallback(targets(), { ...body, stream: true })).response.text();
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

  /**
   * ── An upstream that dies after answering 200 must not end the body silently ──
   *
   * The response and its headers were already sent, so the chain cannot fall
   * back — but a truncated turn that simply ends is read by an agent as a
   * finished one. The body must carry an explicit `error` chunk instead, and the
   * row must say the upstream failed, not that the client left.
   */
  hits.length = 0;
  clearUsageLogs();
  mode = "sse-truncated";
  reset(first.id, { cooldownUntil: null, lastError: null });
  result = await executeFallback(targets(), { ...body, stream: true });
  const truncated = await result.response.text();
  check("a truncated stream says so", /"error"/.test(truncated) && /Upstream stream failed/.test(truncated), truncated.slice(-200));
  check("...and is not logged as a client abort", getUsageLogs(1)[0]?.status === 502, `status ${getUsageLogs(1)[0]?.status}`);
  check("...with no fallback attempted mid-stream", hits.length === 1, `${hits.length} calls`);
  mode = "ok";

  /**
   * ── A combo must move on when the first model is not there ────────────────
   *
   * The reported bug: a combo listed several models, the first answered 404, and
   * the request stopped instead of trying the second. `classifyError` treated
   * every 4xx as "the request is wrong, retrying cannot help" — true when the
   * targets are several keys of one provider serving one model, and false in a
   * combo, where the next target is a *different model* that may well have it.
   *
   * The two scopes are exercised against the same fake upstream, because the
   * same 404 has to mean two different things depending on what the next target
   * is.
   */
  const { updateConnection: tune } = await import("../src/store/repos.js");
  for (const id of made) tune(id, { cooldownUntil: null, lastError: null, models: [{ id: "llama-3.3-70b-versatile", name: "L" }] });

  // Two connections of one provider serving one model = "same model".
  mode = "404";
  hits.length = 0;
  clearUsageLogs();
  for (const id of made) tune(id, { cooldownUntil: null, lastError: null });
  result = await executeFallback(targets(), body);
  check("a 404 does not fall through between keys of one model", result.attempts === 1, `attempts=${result.attempts}`);

  // Now the same 404, but the targets are different models sharing a combo.
  const comboA = createConnection({
    provider: "groq", label: "combo-a", authType: "apikey", credentials: { apiKey: "k-a" },
    priority: 0, models: [{ id: "model-a", name: "A" }],
  });
  const comboB = createConnection({
    provider: "groq", label: "combo-b", authType: "apikey", credentials: { apiKey: "k-b" },
    priority: 1, models: [{ id: "model-b", name: "B" }],
  });
  made.push(comboA.id, comboB.id);

  const comboBody = { model: "model-a", messages: [{ role: "user", content: "hi" }] };

  /** Both members fail, each for a different reason. */
  askedModels.length = 0;
  clearUsageLogs();
  mode = "404";
  result = await executeFallback(
    [
      { provider: "groq", model: "model-a", connection: comboA, proxy: null },
      { provider: "groq", model: "model-b", connection: comboB, proxy: null },
    ],
    comboBody,
    "openai",
    { combo: "test", scope: "distinct-models" }
  );
  check("a 404 in a combo tries the next model", result.attempts === 2, `attempts=${result.attempts}`);
  check("and both models were actually asked", askedModels.join(",") === "model-a,model-b", askedModels.join(","));

  json = await result.response.json();
  check(
    "all failures are reported, not just the last",
    /All 2 targets failed/.test(json.error?.message ?? ""),
    JSON.stringify(json.error?.message).slice(0, 200)
  );
  check(
    "naming each model and its error",
    /model-a/.test(json.error?.message ?? "") && /model-b/.test(json.error?.message ?? ""),
    JSON.stringify(json.error?.message).slice(0, 300)
  );
  check("with the per-target verdicts structured too", Array.isArray(json.error?.attempts) && json.error.attempts.length === 2, JSON.stringify(json.error?.attempts));

  // A 400 that names the model behaves like a 404 inside a combo.
  askedModels.length = 0;
  clearUsageLogs();
  mode = "400-model";
  result = await executeFallback(
    [
      { provider: "groq", model: "model-a", connection: comboA, proxy: null },
      { provider: "groq", model: "model-b", connection: comboB, proxy: null },
    ],
    comboBody,
    "openai",
    { combo: "test", scope: "distinct-models" }
  );
  check("a model-shaped 400 also falls through in a combo", result.attempts === 2, `attempts=${result.attempts}`);

  /**
   * But a 400 about the *request* is the same on every member, so a combo must
   * not march a malformed request through all of them and record a failure
   * against each healthy connection on the way.
   */
  askedModels.length = 0;
  clearUsageLogs();
  mode = "400-body";
  result = await executeFallback(
    [
      { provider: "groq", model: "model-a", connection: comboA, proxy: null },
      { provider: "groq", model: "model-b", connection: comboB, proxy: null },
    ],
    comboBody,
    "openai",
    { combo: "test", scope: "distinct-models" }
  );
  check("a request-shaped 400 stops the chain", result.attempts === 1, `attempts=${result.attempts}`);
  check("so only one member was tried", askedModels.length === 1, askedModels.join(","));

  /**
   * A 400 saying the prompt exceeds THIS model's context window must fall through
   * a combo: the members are different models with different windows, so the next
   * one may well accept the same request. Stopping here is what made a combo of
   * four models die on the first when only it was too small.
   */
  askedModels.length = 0;
  clearUsageLogs();
  mode = "400-context";
  result = await executeFallback(
    [
      { provider: "groq", model: "model-a", connection: comboA, proxy: null },
      { provider: "groq", model: "model-b", connection: comboB, proxy: null },
    ],
    comboBody,
    "openai",
    { combo: "test", scope: "distinct-models" }
  );
  check("a context-length 400 falls through in a combo", result.attempts === 2, `attempts=${result.attempts}`);
  check("...reaching the next member", askedModels.length === 2, askedModels.join(","));

  // Between two keys of the SAME model it must still stop at once: that model's
  // window is a property of the model, identical on every key.
  askedModels.length = 0;
  clearUsageLogs();
  mode = "400-context";
  result = await executeFallback(targets(), body);
  check("a context-length 400 stops between keys of one model", result.attempts === 1, `attempts=${result.attempts}`);

  // And the same 400 stops immediately between keys of one model, as before.
  mode = "400-body";
  clearUsageLogs();
  result = await executeFallback(targets(), body);
  check("a request-shaped 400 stops between keys too", result.attempts === 1, `attempts=${result.attempts}`);

  // Auth is never worth retrying, in either scope.
  mode = "401";
  clearUsageLogs();
  result = await executeFallback(
    [
      { provider: "groq", model: "model-a", connection: comboA, proxy: null },
      { provider: "groq", model: "model-b", connection: comboB, proxy: null },
    ],
    comboBody,
    "openai",
    { combo: "test", scope: "distinct-models" }
  );
  check("a 401 stops a combo too", result.attempts === 1, `attempts=${result.attempts}`);
  check("and a single failure is not wrapped in an 'All n failed' list", !/All \d+ targets failed/.test(((await result.response.clone().json()) as any).error?.message ?? ""));

  /**
   * A 403 is auth *unless* it is about the model.
   *
   * Providers gate a subscription-only or higher-tier model with a 403 on a key
   * that is otherwise valid. Across a combo of different models the next member
   * may be on the caller's tier, so that 403 must fall through; between sibling
   * keys of one model it must stop, because the same model is refused for the
   * same reason on every key.
   */
  askedModels.length = 0;
  clearUsageLogs();
  mode = "403";
  result = await executeFallback(
    [
      { provider: "groq", model: "model-a", connection: comboA, proxy: null },
      { provider: "groq", model: "model-b", connection: comboB, proxy: null },
    ],
    comboBody,
    "openai",
    { combo: "test", scope: "distinct-models" }
  );
  check("a model-scoped 403 falls through a combo", result.attempts === 2, `attempts=${result.attempts}`);
  check("...reaching the next member", askedModels.length === 2, askedModels.join(","));

  askedModels.length = 0;
  clearUsageLogs();
  mode = "403";
  reset(first.id, { cooldownUntil: null, lastError: null });
  reset(second.id, { cooldownUntil: null, lastError: null });
  result = await executeFallback(targets(), body);
  check("a 403 stops between keys of one model", result.attempts === 1, `attempts=${result.attempts}`);

  /**
   * 410 Gone — the model is retired upstream, permanently.
   *
   * It must advance the chain (a combo has other members; even a same-model pool
   * has nothing to gain but must not hang), and — unlike a bare 404 — it is the
   * signal the retirement pass acts on, so the failure has to reach the client
   * as a real error when nothing else can serve it.
   */
  askedModels.length = 0;
  clearUsageLogs();
  mode = "410";
  reset(first.id, { cooldownUntil: null, lastError: null });
  reset(second.id, { cooldownUntil: null, lastError: null });
  result = await executeFallback(targets(), body);
  check("a 410 falls through", result.attempts === 2, `attempts=${result.attempts}`);
  check("a 410 with every target gone surfaces as an error", result.response.status === 410, `status=${result.response.status}`);

  /**
   * The 410 above must also take the model out of rotation.
   *
   * This is what makes retirement pay off: the next request for the same model
   * must not pick the corpse again. `selectByModel` only skips a model that is
   * explicitly present-and-disabled, so the flag has to be on the list — and it
   * must NOT be dropped, or the connection falls back to "unscanned, try me".
   */
  {
    const { getConnectionById: getConn } = await import("../src/store/repos.js");
    const after = getConn(first.id);
    const model = after?.models.find((m) => m.id === "llama-3.3-70b-versatile");
    check("the 410 switched the model off", model?.enabled === false, JSON.stringify(model));
    check("and recorded why", /Retired upstream/.test(model?.lastTest?.error ?? ""), model?.lastTest?.error);
    check(
      "the id is still on the list, so the connection is not treated as unscanned",
      after?.models.some((m) => m.id === "llama-3.3-70b-versatile") === true
    );

    // Both keys serve the same model, so both saw the same 410 and both were
    // retired — the verdict is about the model, not the key.
    hits.length = 0;
    clearUsageLogs();
    const secondConn = getConn(second.id);
    check(
      "the sibling key retired the same model",
      secondConn?.models[0]?.enabled === false,
      JSON.stringify(secondConn?.models[0])
    );

    // Re-enable for the cases that follow.
    const { updateConnection: resetConn } = await import("../src/store/repos.js");
    resetConn(first.id, { models: [{ id: "llama-3.3-70b-versatile", name: "L" }] });
    resetConn(second.id, { models: [{ id: "llama-3.3-70b-versatile", name: "L" }] });
  }

  /**
   * ── An exhausted pass is remembered across requests, not re-tried first ────
   *
   * The reported bug: a combo listed a member whose account was out of pass
   * (402 "Pass allowance used up") ahead of a working one. The first request
   * paid the 402, fell through, and succeeded — but *every* later request did the
   * same, because nothing kept the verdict. Here the two configs share one
   * upstream: on the very first request both keys are asked (the combo's fixed
   * order), and only then is the first marked out of pass.
   */
  {
    resetExhausted();
    const passA = createConnection({
      provider: "groq", label: "pass-a", authType: "apikey", credentials: { apiKey: "pass-a" },
      priority: 0, models: [{ id: "model-pass-exhausted", name: "P" }],
    });
    const passB = createConnection({
      provider: "groq", label: "pass-b", authType: "apikey", credentials: { apiKey: "pass-b" },
      priority: 1, models: [{ id: "model-b", name: "B" }],
    });
    made.push(passA.id, passB.id);

    mode = "ok"; // the 402 for the pass member is keyed on its model id above
    const passTargets = [
      { provider: "groq", model: "model-pass-exhausted", connection: passA, proxy: null },
      { provider: "groq", model: "model-b", connection: passB, proxy: null },
    ];
    const passBody = { model: "model-pass-exhausted", messages: [{ role: "user", content: "hi" }] };
    const comboOpts = { combo: "passcombo", scope: "distinct-models" as const };

    // First request: the pass member 402s, the next answers.
    askedModels.length = 0;
    clearUsageLogs();
    let r = await executeFallback(passTargets, passBody, "openai", comboOpts);
    check("an exhausted pass still falls through", r.response.status === 200, `status=${r.response.status}`);
    check("both members were tried the first time", askedModels.join(",") === "model-pass-exhausted,model-b", askedModels.join(","));

    // Second request: the pass member must NOT be tried first — it goes behind.
    askedModels.length = 0;
    r = await executeFallback(passTargets, passBody, "openai", comboOpts);
    check("the exhausted member is demoted on the next request", askedModels[0] === "model-b", askedModels.join(","));

    resetExhausted();
  }

  /**
   * ── A quota-shaped 429 is remembered like an exhausted pass ────────────────
   *
   * The reported bug: ModelScope answered 429 "insufficient balance" and the
   * combo stayed on river, retrying ModelScope first on *every* request. A plain
   * rate-limit 429 still should not be remembered — it clears in seconds.
   */
  {
    resetExhausted();
    const qA = createConnection({
      provider: "groq", label: "quota-a", authType: "apikey", credentials: { apiKey: "quota-a" },
      priority: 0, models: [{ id: "model-quota-429", name: "Q" }],
    });
    const qB = createConnection({
      provider: "groq", label: "quota-b", authType: "apikey", credentials: { apiKey: "quota-b" },
      priority: 1, models: [{ id: "model-b", name: "B" }],
    });
    made.push(qA.id, qB.id);
    mode = "ok";
    const qTargets = [
      { provider: "groq", model: "model-quota-429", connection: qA, proxy: null },
      { provider: "groq", model: "model-b", connection: qB, proxy: null },
    ];
    const qBody = { model: "model-quota-429", messages: [{ role: "user", content: "hi" }] };
    const qOpts = { combo: "quotacombo", scope: "distinct-models" as const };

    askedModels.length = 0;
    let r = await executeFallback(qTargets, qBody, "openai", qOpts);
    check("a quota 429 still falls through", r.response.status === 200, `status=${r.response.status}`);
    check("both members tried first", askedModels.join(",") === "model-quota-429,model-b", askedModels.join(","));

    askedModels.length = 0;
    r = await executeFallback(qTargets, qBody, "openai", qOpts);
    check("the quota-429 member is demoted next request", askedModels[0] === "model-b", askedModels.join(","));

    // A plain rate-limit 429 in a combo must NOT be remembered: the member is
    // still tried first next time (it has only cooldown to protect it).
    resetExhausted();
    const rA = createConnection({
      provider: "groq", label: "rate-a", authType: "apikey", credentials: { apiKey: "rate-a" },
      priority: 0, models: [{ id: "model-a", name: "A" }],
    });
    made.push(rA.id);
    const rateTargets = [
      { provider: "groq", model: "model-a", connection: rA, proxy: null },
      { provider: "groq", model: "model-b", connection: qB, proxy: null },
    ];
    // The fake answers 429 "Rate limit reached" for anything in mode "429".
    mode = "429";
    askedModels.length = 0;
    reset(rA.id, { cooldownUntil: null, lastError: null });
    await executeFallback(rateTargets, { model: "model-a", messages: [{ role: "user", content: "hi" }] }, "openai", { combo: "ratecombo", scope: "distinct-models" });
    askedModels.length = 0;
    reset(rA.id, { cooldownUntil: null, lastError: null });
    mode = "ok";
    await executeFallback(rateTargets, { model: "model-a", messages: [{ role: "user", content: "hi" }] }, "openai", { combo: "ratecombo", scope: "distinct-models" });
    check("a plain rate-limit 429 is not remembered across requests", askedModels[0] === "model-a", askedModels.join(","));

    resetExhausted();
  }

  /**
   * ── A 400 about the model's own output cap falls through a combo ──────────
   *
   * "max_completion_tokens is limited to 32768 for <model>" is a property of
   * that model. The next member may allow more, so the chain must advance
   * instead of dying on the first member — the reported bug (the combo stopped
   * at scaleaway with a 400).
   */
  {
    const capA = createConnection({
      provider: "groq", label: "cap-a", authType: "apikey", credentials: { apiKey: "cap-a" },
      priority: 0, models: [{ id: "model-token-cap", name: "C" }],
    });
    const capB = createConnection({
      provider: "groq", label: "cap-b", authType: "apikey", credentials: { apiKey: "cap-b" },
      priority: 1, models: [{ id: "model-b", name: "B" }],
    });
    made.push(capA.id, capB.id);
    askedModels.length = 0;
    mode = "ok";
    const result = await executeFallback(
      [
        { provider: "groq", model: "model-token-cap", connection: capA, proxy: null },
        { provider: "groq", model: "model-b", connection: capB, proxy: null },
      ],
      { model: "model-token-cap", messages: [{ role: "user", content: "hi" }] },
      "openai",
      { combo: "capcombo", scope: "distinct-models" }
    );
    check("a per-model token-cap 400 falls through to the next member", askedModels.join(",") === "model-token-cap,model-b", askedModels.join(","));
    check("and the next member answers", result.response.status === 200, `status=${result.response.status}`);
  }

  /**
   * ── A non-streaming request whose upstream answers in SSE ─────────────────
   *
   * The reported bug: "Unexpected token 'e', \"event: res\"... is not valid
   * JSON". A Codex-style upstream (or any gateway) answered a `stream:false`
   * request with an SSE body but labeled it `application/json` (or sent no
   * content-type), so the strategy's `.json()` threw on the first `event:`
   * line. The fix sniffs the body when the header does not already say SSE and
   * reassembles a stream into the completion the client asked for.
   */
  askedModels.length = 0;
  hits.length = 0;
  clearUsageLogs();
  for (const id of made) tune(id, { cooldownUntil: null, lastError: null, models: [{ id: "llama-3.3-70b-versatile", name: "L" }] });
  mode = "sse-mislabeled";
  result = await executeFallback(targets(), body);
  check("an SSE body mislabeled as JSON does not throw", result.response.status === 200, `status ${result.response.status}`);
  json = await result.response.json();
  check("the mislabeled stream is reassembled into a completion", json.choices?.[0]?.message?.content === "Hi", JSON.stringify(json.choices?.[0]?.message));
  check("and its finish reason survives", json.choices?.[0]?.finish_reason === "stop", String(json.choices?.[0]?.finish_reason));
  await new Promise((r) => setTimeout(r, 30));
  check("the reassembled request logs its tokens", getUsageLogs(1)[0]?.promptTokens === 7, String(getUsageLogs(1)[0]?.promptTokens));

  /**
   * ── A 200 with an unparseable (empty) body is a failed target, not a crash ──
   * Before the guard, JSON.parse("") threw into the outer catch, which demoted
   * the connection with a 10s cooldown and logged a transport failure against a
   * key that had answered 200.
   */
  for (const id of made) tune(id, { cooldownUntil: null, lastError: null, models: [{ id: "llama-3.3-70b-versatile", name: "L" }] });
  clearUsageLogs();
  mode = "empty-200";
  const beforeEmpty = getConnectionById(first.id)!.stats.consecutiveFailures;
  result = await executeFallback([{ provider: "groq", model: "llama-3.3-70b-versatile", connection: getConnectionById(first.id)!, proxy: null }], body);
  check("an empty 200 body does not crash", result.response.status === 502, `status ${result.response.status}`);
  check("an empty 200 body does not demote the connection", getConnectionById(first.id)!.stats.consecutiveFailures === beforeEmpty, `${beforeEmpty} → ${getConnectionById(first.id)!.stats.consecutiveFailures}`);

  /**
   * ── A 200 carrying an error object (aggregators) is a failed target ─────────
   * OpenRouter and others return HTTP 200 with {"error":...} and no choices;
   * passed through as success, the client got an empty 200 and fallback never
   * advanced.
   */
  clearUsageLogs();
  mode = "200-error";
  result = await executeFallback(targets(), body);
  check("a 200 with an error body is surfaced as a failure", result.response.status === 502, `status ${result.response.status}`);
  json = await result.response.json();
  check("and the upstream message is carried", /no available model provider/.test(json.error?.message ?? ""), JSON.stringify(json.error));

  /**
   * ── A 400 that refuses one *parameter* is retried once without it ─────────
   *
   * The reported failure: `400 temperature is deprecated for this model`, and
   * `400 response_format.type: Input should be 'json_schema'`. Both are a
   * capability statement about the endpoint, not the caller's mistake, so the
   * field is dropped (or rewritten) and the request is sent once more — inside
   * the same attempt, so a combo does not advance to an unrelated member.
   *
   * Two properties are asserted that the code could easily get wrong:
   *  - a *range* complaint ("temperature must be between 0 and 2") is the
   *    caller's bug and must NOT be papered over;
   *  - the verdict is remembered, so the next request leaves the field out
   *    before sending and pays no 400 at all.
   */
  {
    resetParamRepairs();
    // The refusal above is keyed on the model + the body, not on `mode`, so the
    // fake must be answering normally once the field is gone.
    mode = "ok";
    const tempConn = createConnection({
      provider: "groq", label: "temp-deprecated", authType: "apikey", credentials: { apiKey: "temp-key" },
      priority: 0, models: [{ id: "model-temp-deprecated", name: "T" }],
    });
    made.push(tempConn.id);
    const tempTargets = [
      { provider: "groq", model: "model-temp-deprecated", connection: tempConn, proxy: null },
    ];
    const tempBody = {
      model: "model-temp-deprecated",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.3,
    };

    askedModels.length = 0;
    clearUsageLogs();
    let r = await executeFallback(tempTargets, tempBody);
    check("a refused parameter is retried, not failed", r.response.status === 200, `status=${r.response.status}`);
    check("...and the retry answers", r.attempts === 1, `attempts=${r.attempts}`);

    // Second request: the field is left out before it is sent, so the fake
    // (which only refuses when `temperature` is present) is answered first try.
    hits.length = 0;
    askedModels.length = 0;
    clearUsageLogs();
    r = await executeFallback(tempTargets, tempBody);
    check("the next request omits it without a wasted 400", r.response.status === 200 && hits.length === 1, `status=${r.response.status} calls=${hits.length}`);

    /**
     * The operator is not assumed to have a console: on a remote deployment the
     * Usage tab is the only log there is, so the row has to say that a
     * parameter was dropped rather than read as a clean 200.
     *
     * This second request took the *remembered* path — the field was removed
     * before sending, so no 400 was ever parsed and the note is the one built
     * from the prune, not from an upstream refusal.
     */
    const repairedRow = getUsageLogs(1)[0];
    check(
      "a pruned parameter is named in the usage row",
      /'temperature'/.test(repairedRow?.error ?? "") && /refused/.test(repairedRow?.error ?? ""),
      String(repairedRow?.error)
    );

    /**
     * A range error is the caller's mistake. Dropping the field would silently
     * give them the endpoint's default instead of the value they asked for, so
     * the 400 must come back to them — and must not be remembered as a repair.
     */
    const rangeConn = createConnection({
      provider: "groq", label: "temp-range", authType: "apikey", credentials: { apiKey: "range-key" },
      priority: 0, models: [{ id: "model-temp-range", name: "R" }],
    });
    made.push(rangeConn.id);
    hits.length = 0;
    clearUsageLogs();
    r = await executeFallback(
      [{ provider: "groq", model: "model-temp-range", connection: rangeConn, proxy: null }],
      { model: "model-temp-range", messages: [{ role: "user", content: "hi" }], temperature: 9 }
    );
    check("an out-of-range parameter is not papered over", r.response.status === 400, `status=${r.response.status}`);
    check("...and it is not retried", hits.length === 1, `${hits.length} calls`);

    // The same body with a legal temperature must still work — the poisoned
    // verdict must not have been recorded for this model at all.
    hits.length = 0;
    clearUsageLogs();
    r = await executeFallback(
      [{ provider: "groq", model: "model-temp-range", connection: rangeConn, proxy: null }],
      { model: "model-temp-range", messages: [{ role: "user", content: "hi" }], temperature: 0.5 }
    );
    check("a valid value still reaches the model afterwards", r.response.status === 200, `status=${r.response.status}`);

    /**
     * `json_object` where the endpoint only accepts `json_schema` is a rewrite,
     * not an omission: dropping it would lose the caller's request for JSON.
     */
    const jsonConn = createConnection({
      provider: "groq", label: "json-schema-only", authType: "apikey", credentials: { apiKey: "json-key" },
      priority: 0, models: [{ id: "model-json-schema-only", name: "J" }],
    });
    made.push(jsonConn.id);
    const jsonTargets = [
      { provider: "groq", model: "model-json-schema-only", connection: jsonConn, proxy: null },
    ];
    const jsonBody = {
      model: "model-json-schema-only",
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_object" },
    };

    askedModels.length = 0;
    clearUsageLogs();
    r = await executeFallback(jsonTargets, jsonBody);
    check("a json_object refusal is recovered", r.response.status === 200, `status=${r.response.status}`);

    hits.length = 0;
    askedModels.length = 0;
    clearUsageLogs();
    r = await executeFallback(jsonTargets, jsonBody);
    check("...and the rewrite is remembered", r.response.status === 200 && hits.length === 1, `status=${r.response.status} calls=${hits.length}`);

    /**
     * ── The verdict belongs to one endpoint + model, and to nothing else ─────
     *
     * The memory is a prefix match over `JSON.stringify([provider, baseUrl,
     * model])`, which is correct only because the closing quote of the model id
     * is kept: `gpt-4` must not match `gpt-4o`. It is also keyed by the
     * endpoint's own base URL, so two gateways that happen to serve the same
     * model id do not inherit each other's refusal — they are different servers
     * with different code.
     */
    const deprec = "`temperature` is deprecated for this model.";
    rememberParamRepair({ provider: "custom", baseUrl: "https://a.example/v1" }, "gpt-4", {
      field: "temperature", how: "drop", reason: deprec,
    });

    const sibling = { temperature: 0.2 };
    applyRememberedRepairs(sibling, { provider: "custom", baseUrl: "https://a.example/v1" }, "gpt-4o");
    check("a repair does not leak to a model whose id it prefixes", sibling.temperature === 0.2, JSON.stringify(sibling));

    const otherBody = { temperature: 0.2 };
    applyRememberedRepairs(otherBody, { provider: "custom", baseUrl: "https://b.example/v1" }, "gpt-4");
    check("...nor to the same model id on another endpoint", otherBody.temperature === 0.2, JSON.stringify(otherBody));

    const sameBody = { temperature: 0.2 };
    const applied = applyRememberedRepairs(sameBody, { provider: "custom", baseUrl: "https://a.example/v1" }, "gpt-4");
    check("...but does apply to the endpoint and model that earned it", applied.some((r) => r.field === "temperature") && sameBody.temperature === undefined, JSON.stringify(sameBody));

    /**
     * A field the body never carried is never "repaired". Acting on it would
     * turn an unrelated request into a different one — and, for `stop`, remove
     * a stop sequence the caller did set under the other dialect's spelling.
     */
    const absent: any = { messages: [] };
    check("a body without the field is left alone", applyRememberedRepairs(absent, { provider: "custom", baseUrl: "https://a.example/v1" }, "gpt-4").length === 0 && absent.temperature === undefined);

    // A message that names the field but complains about its value is not a
    // capability statement, whatever refusal words it also contains.
    check(
      "a value complaint is not planned as a repair",
      planParamRepair(400, "unsupported temperature: must be between 0 and 2", { temperature: 5 }) === null
    );
    check(
      "a type complaint is not planned either",
      planParamRepair(422, "top_p: Input should be a valid number", { top_p: "0.9" }) === null
    );
    /**
     * The mirror case, and the reason `must be` alone must not veto a repair:
     * "must not be set" is a capability statement wearing value-shaped words.
     * Treating it as a value error would leave this model unusable through the
     * router, which is exactly the bug being fixed.
     */
    check(
      "'must not be set' is repaired, not vetoed",
      planParamRepair(400, "`temperature` must not be set for this model", { temperature: 0.2 })?.field === "temperature"
    );
    // And the field has to be on the body for anything to be planned at all.
    check(
      "a field absent from the body is not planned",
      planParamRepair(400, "`temperature` is deprecated for this model.", { messages: [] }) === null
    );
    // Only 400 and 422 are validation verdicts here.
    check(
      "a 500 naming a parameter is not treated as validation",
      planParamRepair(500, "`temperature` is deprecated for this model.", { temperature: 0.1 }) === null
    );

    // `stop` and `stop_sequences` are one idea; a drop clears whichever is on
    // the body, so a verdict remembered from one dialect works on the other.
    const stops = { stop_sequences: ["END"] };
    applyParamRepair(stops, { field: "stop", how: "drop", reason: "" });
    check("dropping 'stop' also clears 'stop_sequences'", stops.stop_sequences === undefined, JSON.stringify(stops));

    /**
     * The repair runs on the *translated* body, and the translators do not
     * leave these knobs at the top level:
     *
     *  - Gemini nests them in `generationConfig` and renames them
     *    (`topP`/`topK`/`stopSequences`), so `delete body.top_p` would report
     *    success and change nothing;
     *  - `/responses` has no `response_format` at all — `toResponses` folds it
     *    into `text.format`.
     *
     * Both are exercised here, because a repair that only works on the OpenAI
     * shape would look correct in the one test that matters least.
     */
    const gem = {
      contents: [],
      generationConfig: { temperature: 0.4, topP: 0.9, topK: 40, stopSequences: ["X"] },
    };
    applyParamRepair(gem, { field: "temperature", how: "drop", reason: "" });
    check("a Gemini body loses generationConfig.temperature", gem.generationConfig.temperature === undefined && gem.generationConfig.topP === 0.9, JSON.stringify(gem.generationConfig));

    applyParamRepair(gem, { field: "top_p", how: "drop", reason: "" });
    check("...and its renamed topP", gem.generationConfig.topP === undefined, JSON.stringify(gem.generationConfig));

    applyParamRepair(gem, { field: "stop", how: "drop", reason: "" });
    check("...and its stopSequences", gem.generationConfig.stopSequences === undefined && gem.generationConfig.topK === 40, JSON.stringify(gem.generationConfig));

    // Nothing is invented: a body with no generationConfig must not gain one.
    const noGen: any = { contents: [] };
    applyParamRepair(noGen, { field: "temperature", how: "drop", reason: "" });
    check("no generationConfig is created to delete from", noGen.generationConfig === undefined, JSON.stringify(noGen));

    // The rewrite follows the caller's json_object to wherever it was folded.
    const responsesBody = { model: "m", input: [], text: { format: { type: "json_object" } } };
    check(
      "a json_object folded into text.format is recognised",
      planParamRepair(400, "response_format.type: Input should be 'json_schema'", responsesBody)?.field === "response_format"
    );
    applyParamRepair(responsesBody, { field: "response_format", how: "json-schema", reason: "" });
    check(
      "and rewritten in place, not beside it",
      (responsesBody.text as any).format.type === "json_schema" && (responsesBody as any).response_format === undefined,
      JSON.stringify(responsesBody)
    );

    /**
     * ── A schema form whose detail is incomplete keeps the caller's schema ───
     *
     * "response_format.json_schema.strict: Field required" is a different
     * failure from "Input should be 'json_schema'", and it deserves a different
     * fix. The caller supplied a schema — their own output contract — so
     * replacing it with a permissive object schema would silently widen what
     * the model may answer. Only the missing member is supplied.
     */
    const ownSchema = { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false };
    const strictConn = createConnection({
      provider: "groq", label: "schema-strict", authType: "apikey", credentials: { apiKey: "strict-key" },
      priority: 0, models: [{ id: "model-schema-strict-required", name: "S" }],
    });
    made.push(strictConn.id);
    const strictTargets = [
      { provider: "groq", model: "model-schema-strict-required", connection: strictConn, proxy: null },
    ];
    const strictBody = {
      model: "model-schema-strict-required",
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { name: "out", schema: ownSchema } },
    };

    hits.length = 0;
    clearUsageLogs();
    r = await executeFallback(strictTargets, strictBody);
    check("an incomplete schema form is recovered", r.response.status === 200, `status=${r.response.status}`);

    hits.length = 0;
    clearUsageLogs();
    r = await executeFallback(strictTargets, strictBody);
    check("...and the filled member is remembered", r.response.status === 200 && hits.length === 1, `status=${r.response.status} calls=${hits.length}`);

    /**
     * ── A schema entry missing two members is completed in one attempt ───────
     *
     * The reported Claude case: the gateway requires both `strict` and `name`
     * and reports them together. Filling only the first and then quitting left
     * the request failing once and succeeding only when the client retried. Both
     * members must be filled before the request is served.
     */
    resetParamRepairs();
    mode = "ok";
    const twoConn = createConnection({
      provider: "groq", label: "schema-two-members", authType: "apikey", credentials: { apiKey: "two-key" },
      priority: 0, models: [{ id: "model-schema-two-members", name: "T" }],
    });
    made.push(twoConn.id);
    const twoTargets = [
      { provider: "groq", model: "model-schema-two-members", connection: twoConn, proxy: null },
    ];
    const twoBody = {
      model: "model-schema-two-members",
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { schema: { type: "object", properties: { a: { type: "string" } } } } },
    };
    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    r = await executeFallback(twoTargets, twoBody);
    check("a schema missing two members is completed in one attempt", r.response.status === 200, `status=${r.response.status}`);
    const twoSend = seenBodies.at(-1)?.response_format?.json_schema;
    check(
      "...both strict and name are filled",
      twoSend?.strict !== undefined && twoSend?.name !== undefined,
      JSON.stringify(twoSend)
    );

    // And the next request pays no 422: both members come from the remembered verdicts.
    hits.length = 0;
    clearUsageLogs();
    r = await executeFallback(twoTargets, twoBody);
    check("...and the two replies are remembered", r.response.status === 200 && hits.length === 1, `status=${r.response.status} calls=${hits.length}`);

    /**
     * ── A `strict: false` the gateway refuses is flipped to `true` ───────────
     *
     * "response_format.json_schema.strict: Input should be True" is a capability
     * statement, not a missing member: `strict` is present but wrong. A caller
     * whose JSON-schema genuinely has `strict: false`, or an earlier pass that
     * filled the OpenAI default, both have to become `true` for this endpoint.
     */
    resetParamRepairs();
    mode = "ok";
    const trueConn = createConnection({
      provider: "groq", label: "schema-strict-true", authType: "apikey", credentials: { apiKey: "true-key" },
      priority: 0, models: [{ id: "model-schema-strict-true", name: "TT" }],
    });
    made.push(trueConn.id);
    const trueTargets = [
      { provider: "groq", model: "model-schema-strict-true", connection: trueConn, proxy: null },
    ];
    const trueBody = {
      model: "model-schema-strict-true",
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { name: "out", strict: false, schema: { type: "object", properties: { a: { type: "string" } } } } },
    };
    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    r = await executeFallback(trueTargets, trueBody);
    check("a strict:false the gateway refuses is recovered", r.response.status === 200, `status=${r.response.status}`);
    check(
      "...and the shipped strict is true",
      seenBodies.at(-1)?.response_format?.json_schema?.strict === true,
      JSON.stringify(seenBodies.at(-1)?.response_format?.json_schema)
    );
    // The caller's schema is still theirs.
    check(
      "...with the caller's schema untouched",
      JSON.stringify(seenBodies.at(-1)?.response_format?.json_schema?.schema) ===
        JSON.stringify({ type: "object", properties: { a: { type: "string" } } }),
      JSON.stringify(seenBodies.at(-1)?.response_format?.json_schema?.schema)
    );

    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    r = await executeFallback(trueTargets, trueBody);
    check("...and the flip is remembered", r.response.status === 200 && hits.length === 1 && seenBodies.at(-1)?.response_format?.json_schema?.strict === true, `status=${r.response.status} calls=${hits.length}`);

    /**
     * ── Missing, then refused-as-false: two complaints about one member ─────
     *
     * The gateway reports "strict: Field required" first, then — after the fill
     * writes `false` — "Input should be True". Keying both as `response_format.
     * strict` made the loop consider the second already done and quit with the
     * request failing. The two must carry distinct keys so the flip still runs.
     */
    resetParamRepairs();
    mode = "ok";
    const strictCascConn = createConnection({
      provider: "groq", label: "schema-strict-cascade", authType: "apikey", credentials: { apiKey: "casc-key" },
      priority: 0, models: [{ id: "model-schema-strict-cascade", name: "CS" }],
    });
    made.push(strictCascConn.id);
    const strictCascTargets = [
      { provider: "groq", model: "model-schema-strict-cascade", connection: strictCascConn, proxy: null },
    ];
    const strictCascBody = {
      model: "model-schema-strict-cascade",
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { name: "out", schema: { type: "object" } } },
    };
    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    r = await executeFallback(strictCascTargets, strictCascBody);
    check("a missing-then-false strict cascade is recovered in one attempt", r.response.status === 200, `status=${r.response.status}`);
    check("...shipping strict:true", seenBodies.at(-1)?.response_format?.json_schema?.strict === true, JSON.stringify(seenBodies.at(-1)?.response_format?.json_schema));
    hits.length = 0;
    clearUsageLogs();
    r = await executeFallback(strictCascTargets, strictCascBody);
    check("...and the cascade is remembered", r.response.status === 200 && hits.length === 1, `status=${r.response.status} calls=${hits.length}`);

    resetParamRepairs();

    // The caller's own contract must come through untouched.
    const wired: any = { response_format: { type: "json_schema", json_schema: { name: "out", schema: ownSchema } } };
    applyParamRepair(wired, {
      field: "response_format",
      how: "json-schema-detail",
      reason: "response_format.json_schema.strict: Field required",
    });
    check(
      "the caller's schema is preserved, not replaced",
      JSON.stringify(wired.response_format.json_schema.schema) === JSON.stringify(ownSchema),
      JSON.stringify(wired.response_format.json_schema.schema)
    );
    check(
      "and only the missing member is added",
      wired.response_format.json_schema.strict === false &&
        wired.response_format.json_schema.name === "out" &&
        Object.keys(wired.response_format.json_schema).sort().join(",") === "name,schema,strict",
      JSON.stringify(wired.response_format.json_schema)
    );

    // A schema member that is genuinely absent is never invented.
    check(
      "a missing schema is not synthesized",
      planParamRepair(422, "response_format.json_schema.strict: Field required", {
        response_format: { type: "json_schema", json_schema: { name: "x" } },
      }) === null
    );

    /**
     * ── A cap the endpoint wants under another name is renamed, not dropped ──
     *
     * GPT-5-family (and o-series) models reject the legacy `max_tokens` cap and
     * accept only `max_completion_tokens`. Dropping it would silently change how
     * much of the answer survives, so the value is moved to the spelling the
     * endpoint named. This is the reported Runware failure.
     */
    const capRefusal =
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.";
    const planned = planParamRepair(400, capRefusal, { max_tokens: 100 });
    check(
      "a refused max_tokens is planned as a rename to max_completion_tokens",
      planned?.how === "rename" && planned.field === "max_tokens" && planned.to === "max_completion_tokens",
      JSON.stringify(planned)
    );
    // The source must be on the body, or nothing is planned.
    check("a body without max_tokens is not renamed", planParamRepair(400, capRefusal, { messages: [] }) === null);
    // The per-model cap ("limited to 32768") names only the long form and is a
    // ceiling, not a spelling — `looksLikeContextLimit`'s case, never a rename.
    check(
      "a per-model cap message is not mistaken for a rename",
      planParamRepair(400, "payload validation: max_completion_tokens is limited to 32768 for this model", {
        max_tokens: 40000,
      }) === null
    );
    // A range complaint about the old name is the caller's mistake, not a rename.
    check(
      "a max_tokens range complaint is not renamed",
      planParamRepair(400, "max_tokens must be between 1 and 4096", { max_tokens: 9000 }) === null
    );

    const renamed: any = { model: "m", max_tokens: 100 };
    applyParamRepair(renamed, { field: "max_tokens", how: "rename", to: "max_completion_tokens", reason: "" });
    check(
      "the cap value moves to max_completion_tokens",
      renamed.max_completion_tokens === 100 && renamed.max_tokens === undefined,
      JSON.stringify(renamed)
    );
    // The json-schema code below `applyParamRepair`'s rename branch must not run.
    check("a rename does not inject response_format", renamed.response_format === undefined, JSON.stringify(renamed));

    const callerWins: any = { max_tokens: 100, max_completion_tokens: 200 };
    applyParamRepair(callerWins, { field: "max_tokens", how: "rename", to: "max_completion_tokens", reason: "" });
    check(
      "the caller's own max_completion_tokens wins over the renamed max_tokens",
      callerWins.max_completion_tokens === 200 && callerWins.max_tokens === undefined,
      JSON.stringify(callerWins)
    );

    // A Gemini body keeps its cap inside generationConfig — nothing top-level
    // is invented by a rename there.
    const gemCap: any = { generationConfig: { maxOutputTokens: 100 } };
    applyParamRepair(gemCap, { field: "max_tokens", how: "rename", to: "max_completion_tokens", reason: "" });
    check(
      "a Gemini body gains no top-level max_completion_tokens from a rename",
      gemCap.max_completion_tokens === undefined && gemCap.generationConfig.maxOutputTokens === 100,
      JSON.stringify(gemCap)
    );

    /**
     * End to end: the retry is inside the attempt (attempts stays 1), the body
     * that actually shipped carried the new name, and the verdict is remembered
     * so the second request pays no 400.
     */
    mode = "ok";
    const capConn = createConnection({
      provider: "groq", label: "max-tokens-renamed", authType: "apikey", credentials: { apiKey: "cap-key" },
      priority: 0, models: [{ id: "model-max-tokens-renamed", name: "C" }],
    });
    made.push(capConn.id);
    const capTargets = [
      { provider: "groq", model: "model-max-tokens-renamed", connection: capConn, proxy: null },
    ];
    const capBody = {
      model: "model-max-tokens-renamed",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 256,
    };

    hits.length = 0;
    askedModels.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    let capResult = await executeFallback(capTargets, capBody);
    check("a refused max_tokens is retried, not failed", capResult.response.status === 200, `status=${capResult.response.status}`);
    check("...inside the same attempt", capResult.attempts === 1, `attempts=${capResult.attempts}`);
    const repairedSend = seenBodies.at(-1);
    check(
      "the retried body carried max_completion_tokens, not max_tokens",
      repairedSend?.max_completion_tokens === 256 && repairedSend?.max_tokens === undefined,
      JSON.stringify(repairedSend)
    );

    hits.length = 0;
    askedModels.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    capResult = await executeFallback(capTargets, capBody);
    check("the next request omits it without a wasted 400", capResult.response.status === 200 && hits.length === 1, `status=${capResult.response.status} calls=${hits.length}`);
    check(
      "...and ships max_completion_tokens from the remembered verdict",
      seenBodies.at(-1)?.max_completion_tokens === 256 && seenBodies.at(-1)?.max_tokens === undefined,
      JSON.stringify(seenBodies.at(-1))
    );

    const capRow = getUsageLogs(1)[0];
    check(
      "a renamed parameter is named in the usage row",
      /'max_tokens'/.test(capRow?.error ?? "") && /max_completion_tokens/.test(capRow?.error ?? "") && /refused/.test(capRow?.error ?? ""),
      String(capRow?.error)
    );

    /**
     * The same on a stream: the retry happens on the raw upstream response,
     * before any SSE body is handed to the client, so a streaming caller is
     * recovered just as a non-streaming one is.
     */
    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    const capStream = await executeFallback(capTargets, { ...capBody, stream: true });
    check("a streaming request with the refused cap is recovered", capStream.response.status === 200, `status=${capStream.response.status}`);
    await capStream.response.text();
    check(
      "the streaming retry shipped the renamed field",
      seenBodies.at(-1)?.max_completion_tokens === 256 && seenBodies.at(-1)?.max_tokens === undefined,
      JSON.stringify(seenBodies.at(-1))
    );

    /**
     * ── Two refusals in one attempt are both repaired ────────────────────────
     *
     * The reported Runware cascade: the body carries `max_tokens` *and*
     * `temperature`; the upstream refuses the cap first, then — on the retry
     * that renamed it — refuses the temperature. A repair loop limited to one
     * fix per attempt fixed the cap and then handed the temperature 400 to the
     * client, which is exactly what the operator saw. Both must be applied
     * before the request is served.
     */
    mode = "ok";
    const cascadeConn = createConnection({
      provider: "groq", label: "cap-and-temp", authType: "apikey", credentials: { apiKey: "cascade-key" },
      priority: 0, models: [{ id: "model-cap-and-temp", name: "CT" }],
    });
    made.push(cascadeConn.id);
    const cascadeTargets = [
      { provider: "groq", model: "model-cap-and-temp", connection: cascadeConn, proxy: null },
    ];
    const cascadeBody = {
      model: "model-cap-and-temp",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 256,
      temperature: 0.7,
    };

    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    let cascadeResult = await executeFallback(cascadeTargets, cascadeBody);
    check("a cap + temperature cascade is repaired in one attempt", cascadeResult.response.status === 200, `status=${cascadeResult.response.status}`);
    check("...and stays inside one attempt", cascadeResult.attempts === 1, `attempts=${cascadeResult.attempts}`);
    const cascadeSend = seenBodies.at(-1);
    check(
      "the served body carried the renamed cap and no temperature",
      cascadeSend?.max_completion_tokens === 256 &&
        cascadeSend?.max_tokens === undefined &&
        cascadeSend?.temperature === undefined,
      JSON.stringify(cascadeSend)
    );
    const cascadeRow = getUsageLogs(1)[0];
    check(
      "both repairs are named in the usage row",
      /max_completion_tokens/.test(cascadeRow?.error ?? "") && /temperature/.test(cascadeRow?.error ?? ""),
      String(cascadeRow?.error)
    );

    // Both verdicts are remembered: the next request pays no 400 at all.
    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    cascadeResult = await executeFallback(cascadeTargets, cascadeBody);
    check("the cascade's repairs are remembered — one upstream call", cascadeResult.response.status === 200 && hits.length === 1, `status=${cascadeResult.response.status} calls=${hits.length}`);

    /**
     * A rename is only remembered once its retry has actually served a request.
     * If the new spelling is refused too, the verdict must NOT be kept — else
     * every later request would ship a body that always fails.
     */
    const poisonConn = createConnection({
      provider: "groq", label: "max-tokens-poisoned", authType: "apikey", credentials: { apiKey: "poison-key" },
      priority: 0, models: [{ id: "model-max-tokens-poisoned", name: "P" }],
    });
    made.push(poisonConn.id);
    const poisonTargets = [
      { provider: "groq", model: "model-max-tokens-poisoned", connection: poisonConn, proxy: null },
    ];
    const poisonBody = { model: "model-max-tokens-poisoned", messages: [{ role: "user", content: "hi" }], max_tokens: 256 };
    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    let poisonResult = await executeFallback(poisonTargets, poisonBody);
    check("a rename whose retry fails is not served", poisonResult.response.status === 400, `status=${poisonResult.response.status}`);

    hits.length = 0;
    seenBodies.length = 0;
    clearUsageLogs();
    poisonResult = await executeFallback(poisonTargets, poisonBody);
    check(
      "an unproven rename is not remembered — the next request still sends max_tokens",
      seenBodies[0]?.max_tokens === 256 && seenBodies[0]?.max_completion_tokens === undefined,
      JSON.stringify(seenBodies[0])
    );

    resetParamRepairs();
  }
} finally {
  for (const id of made) deleteConnection(id);
  clearUsageLogs();
  server.close();
  console.log("\ndone");
}
