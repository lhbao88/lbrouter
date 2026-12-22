/**
 * Checks combo routing (round-robin, weighted, fusion), the connection test
 * service and model discovery against a local fake upstream.
 */
import { createServer } from "node:http";
import { PROVIDERS } from "../src/providers/index.js";
import {
  createConnection,
  deleteConnection,
  getAllConnections,
  createCombo,
  deleteCombo,
  getComboByName,
  clearUsageLogs,
  getUsageLogs,
  getConnectionById,
} from "../src/store/repos.js";
import { resolveTargets } from "../src/strategies/resolve.js";
import { executeRoundRobin } from "../src/strategies/roundRobin.js";
import { executeWeighted, weightedOrder } from "../src/strategies/weighted.js";
import { executeFusion } from "../src/strategies/fusion.js";
import { executeCheapest, cheapestOrder } from "../src/strategies/cheapest.js";
import { testConnection, discoverModels } from "../src/services/connectionTest.js";
import { conversationKey, preferAffine, rememberAffine, forgetAffine, resetAffinity } from "../src/strategies/affinity.js";

const served: string[] = [];

const server = createServer((req, res) => {
  const chunks: any[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url?.includes("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          data: [
            { id: "llama-3.3-70b-versatile" },
            { id: "llama-3.1-8b-instant" },
            { id: "mixtral-8x7b" },
          ],
        })
      );
    }

    const payload = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    served.push(payload.model);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-fake",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: payload.model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: `answer from ${payload.model}` },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
      })
    );
  });
});

await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as any).port;
PROVIDERS.groq.baseUrl = `http://127.0.0.1:${port}/v1`;
PROVIDERS.groq.modelsUrl = `http://127.0.0.1:${port}/v1/models`;

function check(name: string, pass: boolean, extra = "") {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!pass) process.exitCode = 1;
}

const made: string[] = [];
for (const c of getAllConnections()) if (c.provider === "groq") deleteConnection(c.id);

const conn = createConnection({
  provider: "groq",
  label: "combo-key",
  authType: "apikey",
  credentials: { apiKey: "key-x" },
  models: [
    { id: "llama-3.3-70b-versatile", name: "A" },
    { id: "llama-3.1-8b-instant", name: "B" },
  ],
});
made.push(conn.id);

const body = { model: "@x", messages: [{ role: "user", content: "hi" }] };

try {
  clearUsageLogs();

  // ── connection test service ──
  const test = await testConnection(conn);
  check("testConnection succeeds", test.success === true, JSON.stringify(test).slice(0, 120));
  check("testConnection reports latency", (test.latencyMs ?? 0) >= 0);
  check("testConnection names the model", !!test.model, test.model);

  // ── model discovery ──
  const discovered = await discoverModels(conn);
  check("discoverModels hits the provider", discovered.source === "provider", discovered.source);
  check("discoverModels returns ids", discovered.models.length === 3, discovered.models.map((m) => m.id).join(","));

  // ── round-robin ──
  createCombo({
    name: "rr",
    strategy: "round-robin",
    models: ["groq/llama-3.3-70b-versatile", "groq/llama-3.1-8b-instant"],
    stickyLimit: 1,
  });
  served.length = 0;
  for (let i = 0; i < 4; i++) {
    const { targets } = resolveTargets("@rr");
    const r = await executeRoundRobin("rr", targets, body, 1, "openai");
    await r.response.text();
  }
  const rotated = new Set(served).size === 2;
  check("round-robin rotates models", rotated, served.join(" → "));

  // ── sticky round-robin ──
  deleteCombo("rr");
  createCombo({
    name: "rr2",
    strategy: "round-robin",
    models: ["groq/llama-3.3-70b-versatile", "groq/llama-3.1-8b-instant"],
    stickyLimit: 2,
  });
  served.length = 0;
  for (let i = 0; i < 4; i++) {
    const { targets } = resolveTargets("@rr2");
    const r = await executeRoundRobin("rr2", targets, body, 2, "openai");
    await r.response.text();
  }
  check("sticky keeps 2 in a row", served[0] === served[1] && served[2] !== served[1], served.join(" → "));

  // ── weighted ──
  createCombo({
    name: "wt",
    strategy: "weighted",
    models: ["groq/llama-3.3-70b-versatile", "groq/llama-3.1-8b-instant"],
    weights: [9, 1],
    stickyLimit: 1,
  });
  const { targets: wTargets } = resolveTargets("@wt");
  const counts: Record<string, number> = {};
  for (let i = 0; i < 2000; i++) {
    const firstPick = weightedOrder(wTargets)[0].model;
    counts[firstPick] = (counts[firstPick] || 0) + 1;
  }
  const heavyShare = (counts["llama-3.3-70b-versatile"] || 0) / 2000;
  check("weighted honours 9:1", heavyShare > 0.83 && heavyShare < 0.96, `${Math.round(heavyShare * 100)}%`);

  served.length = 0;
  const wr = await executeWeighted("wt", wTargets, body, "openai");
  const wjson: any = await wr.response.json();
  check("weighted returns a real answer", String(wjson.choices?.[0]?.message?.content).startsWith("answer from"));

  // ── cheapest ──
  /**
   * The cheapest strategy answers with the least expensive healthy member,
   * regardless of the order the combo lists them in. Costs are relative, so
   * the test uses plain numbers: a 0.5 member must beat a 2 member even when
   * the 2 is written first, unpriced members sort last, and a failure climbs
   * to the next-cheapest rather than failing the request.
   */
  {
    const mk = (id: string, cost?: number, failures = 0) =>
      ({ provider: "groq", model: id, connection: { id, stats: { consecutiveFailures: failures } }, proxy: null, cost } as any);
    const ordered = cheapestOrder([
      mk("expensive", 2),
      mk("cheap", 0.5),
      mk("free", 0),
      mk("unknown"),
    ]);
    check(
      "cheapestOrder sorts ascending, unpriced last",
      ordered.map((t) => t.model).join(",") === "free,cheap,expensive,unknown",
      ordered.map((t) => `${t.model}=${t.cost ?? "?"}`).join(",")
    );
    const tied = cheapestOrder([mk("b", 1), mk("a", 1), mk("c", 1)]);
    check(
      "equal costs keep their authored order",
      tied.map((t) => t.model).join(",") === "b,a,c",
      tied.map((t) => t.model).join(",")
    );

    // A real combo through the fake upstream: the cheap model must answer.
    createCombo({
      name: "ch",
      strategy: "cheapest",
      models: ["groq/llama-3.3-70b-versatile", "groq/llama-3.1-8b-instant"],
      costs: [5, 1],
      stickyLimit: 1,
    });
    served.length = 0;
    const { targets: chTargets } = resolveTargets("@ch");
    check("cheapest targets carry their cost", chTargets.every((t) => typeof t.cost === "number"), chTargets.map((t) => t.cost).join(","));
    const cr = await executeCheapest("ch", chTargets, body, "openai");
    const cjson: any = await cr.response.json();
    check("cheapest returns a real answer", String(cjson.choices?.[0]?.message?.content).startsWith("answer from"));
    check(
      "cheapest answered with the cheaper member first",
      served[0] === "llama-3.1-8b-instant",
      `first served: ${served[0]}`
    );
  }

  // ── fusion ──
  createCombo({
    name: "fu",
    strategy: "fusion",
    models: ["groq/llama-3.3-70b-versatile", "groq/llama-3.1-8b-instant"],
    judgeModel: "groq/llama-3.3-70b-versatile",
    stickyLimit: 1,
  });
  served.length = 0;
  const { targets: fTargets, judgeTarget } = resolveTargets("@fu");
  check("fusion resolves one target per member", fTargets.length === 2, `${fTargets.length}`);
  check("fusion resolves a judge target", !!judgeTarget, judgeTarget?.model);
  const fr = await executeFusion(fTargets, judgeTarget!, body, getComboByName("fu")!.tuning, "openai");
  const fjson: any = await fr.response.json();
  check("fusion returns a merged answer", !!fjson.choices?.[0]?.message?.content, JSON.stringify(fjson).slice(0, 100));
  check("fusion queried the panel + judge", served.length >= 3, `${served.length} upstream calls`);

  /**
   * ── cache affinity ──
   *
   * A prompt cache lives on the upstream account, so a conversation that the
   * balancer scatters across keys is rewritten at every move and never read
   * back. `preferAffine` brings the previous turn's key to the front without
   * changing anything else, and refuses a key that has failed since.
   */
  resetAffinity();
  const fakeTarget = (id: string, failures = 0) =>
    ({ provider: "groq", model: "m", connection: { id, stats: { consecutiveFailures: failures } }, proxy: null } as any);
  const pool = [fakeTarget("a"), fakeTarget("b"), fakeTarget("c")];
  const convo = { model: "m", messages: [{ role: "system", content: "sys" }, { role: "user", content: "hello" }] };
  const key = conversationKey(convo, "groq/m");
  check("a conversation has a stable key", !!key && key === conversationKey(convo, "groq/m"));
  check(
    "a different first turn is a different conversation",
    conversationKey({ ...convo, messages: [{ role: "system", content: "sys" }, { role: "user", content: "other" }] }, "groq/m") !== key
  );
  check("an unknown conversation leaves the order alone", preferAffine(pool, key)[0].connection.id === "a");
  rememberAffine(key, "c");
  const affine = preferAffine(pool, key);
  check("the previous turn's key is preferred next time", affine[0].connection.id === "c", affine.map((t) => t.connection.id).join(","));
  check(
    "and every other candidate is still behind it, in order",
    affine.slice(1).map((t) => t.connection.id).join(",") === "a,b",
    affine.map((t) => t.connection.id).join(",")
  );
  const flaky = [fakeTarget("a"), fakeTarget("c", 2)];
  check("a key with recent failures is not preferred", preferAffine(flaky, key)[0].connection.id === "a");
  check("a conversation with no stable head has no key", conversationKey({ model: "m", messages: [] }, "groq/m") === null);

  /**
   * A failed turn breaks the pin on the connection that failed, and only on
   * that one: the conversation is still remembered against a key that did
   * answer, so failing over does not also throw away the good affinity.
   */
  resetAffinity();
  rememberAffine(key, "c");
  forgetAffine(key, "a");
  check("failing on another key does not drop the pin", preferAffine(pool, key)[0].connection.id === "c");
  forgetAffine(key, "c");
  check("failing on the pinned key drops it", preferAffine(pool, key)[0].connection.id === "a");
  resetAffinity();
  resetAffinity();

  // ── usage rows accumulated across all of the above ──
  check("usage logged for combos", getUsageLogs(100).some((l) => l.combo === "rr2"), "");

  /**
   * ── what counts as "the upstream retired this model" ──────────────────────
   *
   * The retirement pass acts on this verdict, so its boundary is the safety
   * property: a bare 404 is a routing miss and must never disable a model,
   * while a 410 or an end-of-life 404 is permanent and should.
   */
  {
    const { isModelRetired } = await import("../src/strategies/retire.js");
    check("a 410 is definitive", isModelRetired(410, "Gone"));
    check(
      "a 404 with end-of-life wording counts",
      isModelRetired(404, "The model llama-3.3-70b has reached its end of life and is no longer available")
    );
    check("a 404 saying 'no longer supported' counts", isModelRetired(404, "model X is no longer supported"));
    /**
     * Google's protobuf "entity not found" is the id not existing for this
     * project — Gemini Code Assist's answer for a catalogue codename it does not
     * serve. It retires; a bare "Not Found" (the routing-miss case below) does not.
     */
    check(
      "a 404 'Requested entity was not found' counts",
      isModelRetired(404, 'Requested entity was not found.')
    );
    check("a bare 404 does not", !isModelRetired(404, "Not Found"));
    check("a load balancer's 404 does not", !isModelRetired(404, "Provider returned error"));
    check("a 404 naming an account does not", !isModelRetired(404, "Function 'abc': Not found for account 'x'"));
    check("a 500 never counts", !isModelRetired(500, "the model is no longer available"));
    check("a 429 never counts", !isModelRetired(429, "model deprecated, slow down"));
  }

  /**
   * A transient 429 is not an exhausted pass — the bug that parked all three
   * accounts for an hour.
   *
   * Google's ordinary rate-limit message is "Resource has been exhausted (e.g.
   * check quota)". It contains the word "quota", and matching that bare word
   * treated a sub-second per-model throttle as an out-of-allowance account, so
   * `classifyError` gave it a 3,600,000 ms cooldown — every account at once,
   * over a limit that "Resets in 0s". The word must not decide this alone.
   */
  {
    const { classifyError } = await import("../src/strategies/errors.js");
    const { isPassExhausted } = await import("../src/strategies/comboMemory.js");

    check(
      "Google's rate-limit message is not an exhausted pass",
      !isPassExhausted('Resource has been exhausted (e.g. check quota).')
    );
    const rateLimit = classifyError(429, 'Resource has been exhausted (e.g. check quota).');
    check("a plain rate-limit 429 gets a short cooldown, not an hour", rateLimit.cooldownMs === 60_000, `${rateLimit.cooldownMs}`);

    check("a genuine quota-exceeded message is an exhausted pass", isPassExhausted("Quota exceeded for quota metric 'GenerateContent'"));
    const exhausted = classifyError(429, "insufficient balance");
    check("an exhausted allowance 429 still gets an hour", exhausted.cooldownMs === 3_600_000, `${exhausted.cooldownMs}`);

    /**
     * When Google names a reset delay, honour it — a sub-second `quotaResetDelay`
     * or `RetryInfo.retryDelay` must not become a flat minute.
     */
    const withDelay = classifyError(
      429,
      JSON.stringify({
        error: {
          code: 429,
          message: "You have exhausted your capacity on this model. Resets in 0s.",
          status: "RESOURCE_EXHAUSTED",
          details: [{ metadata: { quotaResetDelay: "628.916725ms" } }],
        },
      })
    );
    check("a named reset delay is honoured, so the throttle cools for <1s", withDelay.cooldownMs !== undefined && withDelay.cooldownMs < 2_000, `${withDelay.cooldownMs}`);

    const withRetryInfo = classifyError(
      429,
      JSON.stringify({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1.5s" }] } })
    );
    check("a RetryInfo Duration is read too", withRetryInfo.cooldownMs === 1_500, `${withRetryInfo.cooldownMs}`);
  }

  /**
   * A model that keeps failing *on this account* is switched off on its own.
   *
   * A scanned catalogue lists ids the account cannot use (a bare 429 with no
   * detail to retire by, a per-model 503); leaving them enabled burns a round
   * trip on every request. Two failures in a row disables it; a success resets
   * the streak, and a scan keeps the off-flag so it does not silently return.
   */
  {
    const { noteModelFailure, noteModelSuccess, isPerModelRefusal } = await import("../src/strategies/retire.js");
    check("a generic 'Too many requests' 429 is not a per-model refusal", !isPerModelRefusal(429, "An error occurred in model serving, error message is: [Too many requests.]"));
    check("a bare 'Resource has been exhausted' 429 is not a per-model refusal", !isPerModelRefusal(429, "Resource has been exhausted (e.g. check quota)"));
    check("an insufficient-balance 429 is a per-model refusal", isPerModelRefusal(429, "insufficient balance"));
    check("an exhausted-quota 429 is a per-model refusal", isPerModelRefusal(429, "exceeded your current quota"));
    check("a 402 is a per-model refusal", isPerModelRefusal(402, "Payment Required"));
    check("a 5xx is never a per-model refusal", !isPerModelRefusal(503, "No capacity available for model x"));
    const c = createConnection({
      provider: "groq", label: "model-fail", authType: "apikey", credentials: { apiKey: "k" },
      priority: 0, models: [{ id: "flaky-model", name: "F" }, { id: "other-model", name: "O" }],
    });
    made.push(c.id);
    const off = (id: string) => getConnectionById(c.id)?.models.find((m) => m.id === id);

    const first = noteModelFailure(c.id, "flaky-model", 429, "insufficient balance");
    check("one failure does not disable the model", first === false && off("flaky-model")?.enabled !== false, `enabled=${off("flaky-model")?.enabled}`);
    const second = noteModelFailure(c.id, "flaky-model", 429, "insufficient balance");
    check("a second consecutive failure disables it", second === true && off("flaky-model")?.enabled === false, `enabled=${off("flaky-model")?.enabled}`);
    check("the failure count is recorded for the dashboard", off("flaky-model")?.lastTest?.failures === 2, String(off("flaky-model")?.lastTest?.failures));
    check("the sibling model is untouched", off("other-model")?.enabled !== false);

    // A success in between breaks the streak, so the next lone failure is not the
    // second in a row and must not disable it.
    const c2 = createConnection({
      provider: "groq", label: "model-reset", authType: "apikey", credentials: { apiKey: "k2" },
      priority: 0, models: [{ id: "streaky", name: "S" }],
    });
    made.push(c2.id);
    noteModelFailure(c2.id, "streaky", 429, "insufficient balance");
    noteModelSuccess(c2.id, "streaky");
    const afterReset = noteModelFailure(c2.id, "streaky", 429, "insufficient balance");
    check("a success resets the streak", afterReset === false && getConnectionById(c2.id)?.models[0].enabled !== false);

    // A plain rate-limit 429 ("Too many requests") is a momentary throttle of a
    // healthy model and must never accrue toward the auto-disable.
    const c1b = createConnection({
      provider: "groq", label: "model-ratelimit", authType: "apikey", credentials: { apiKey: "krl" },
      priority: 0, models: [{ id: "busy-model", name: "B" }],
    });
    made.push(c1b.id);
    const r1 = noteModelFailure(c1b.id, "busy-model", 429, "An error occurred in model serving, error message is: [Too many requests.]");
    const r2 = noteModelFailure(c1b.id, "busy-model", 429, "An error occurred in model serving, error message is: [Too many requests.]");
    const r3 = noteModelFailure(c1b.id, "busy-model", 429, "Resource has been exhausted (e.g. check quota)");
    check(
      "plain rate-limit 429s never disable a model",
      r1 === false && r2 === false && r3 === false &&
        getConnectionById(c1b.id)?.models[0].enabled !== false,
      `r1=${r1} r2=${r2} r3=${r3} enabled=${getConnectionById(c1b.id)?.models[0].enabled}`
    );

    /**
     * A transient connection / upstream error is not evidence about the model.
     * A 5xx, timeout or network error can hit a healthy model and must never
     * count toward the auto-disable.
     */
    const c3 = createConnection({
      provider: "groq", label: "model-transient", authType: "apikey", credentials: { apiKey: "k3" },
      priority: 0, models: [{ id: "healthy-model", name: "H" }],
    });
    made.push(c3.id);
    const s1 = noteModelFailure(c3.id, "healthy-model", 502, "Bad Gateway");
    const s2 = noteModelFailure(c3.id, "healthy-model", 503, "Service Unavailable");
    const s3 = noteModelFailure(c3.id, "healthy-model", 503, "No capacity available");
    const s4 = noteModelFailure(c3.id, "healthy-model", 0, "fetch failed");
    check(
      "transient upstream/network errors never disable a model",
      s1 === false && s2 === false && s3 === false && s4 === false &&
        getConnectionById(c3.id)?.models[0].enabled !== false,
      `s1=${s1} s2=${s2} s3=${s3} s4=${s4} enabled=${getConnectionById(c3.id)?.models[0].enabled}`
    );

    /**
     * A stale streak from a past incident must not make the next lone 429 look
     * like the second failure in a row.
     */
    const c4 = createConnection({
      provider: "groq", label: "model-stale", authType: "apikey", credentials: { apiKey: "k4" },
      priority: 0, models: [{
        id: "old-blip", name: "O",
        lastTest: { ok: false, at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), failures: 1, status: 429, error: "old" },
      }],
    });
    made.push(c4.id);
    const afterStale = noteModelFailure(c4.id, "old-blip", 429, "Too Many Requests");
    check(
      "a streak older than the window starts over",
      afterStale === false && getConnectionById(c4.id)?.models[0].enabled !== false &&
        getConnectionById(c4.id)?.models[0].lastTest?.failures === 1,
      `disabled=${afterStale} failures=${getConnectionById(c4.id)?.models[0].lastTest?.failures}`
    );
  }
} finally {
  for (const name of ["rr", "rr2", "wt", "fu", "ch"]) {
    try { deleteCombo(name); } catch {}
  }
  for (const id of made) deleteConnection(id);
  clearUsageLogs();
  server.close();
  console.log("\ndone");
}
