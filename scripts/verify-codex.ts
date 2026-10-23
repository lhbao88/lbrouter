/**
 * Regressions for the ChatGPT Codex backend, whose request body is an allow-list.
 *
 * `chatgpt.com/backend-api/codex/responses` speaks the Responses dialect but
 * validates it strictly, and three of its rules are ones nothing else in the
 * registry has:
 *
 *  - `store` must be present and `false`. Absent is a 400, `true` is a 400, and
 *    the message is `{"detail":"Store must be set to false"}` — a shape no other
 *    provider uses, so it reached the dashboard as raw JSON.
 *  - `session_id` is refused. An earlier version of this executor *injected* one,
 *    which is why every codex request failed with the store error and then, once
 *    store was fixed, with `Unsupported parameter: session_id`.
 *  - the model ids are Codex's own. A ChatGPT account answers `400 The 'gpt-5'
 *    model is not supported when using Codex with a ChatGPT account` for every id
 *    on the public API, so the curated list has to come from the account's own
 *    catalogue — which is keyed `slug` and gated on a client version.
 *
 * The network is faked with undici's MockAgent: the host is fixed, and the point
 * is to assert exactly what reaches it.
 */
import { MockAgent, setGlobalDispatcher } from "undici";
import { getExecutor, CodexExecutor } from "../src/executors/index.js";
import { testConnection, discoverModels } from "../src/services/connectionTest.js";
import { getRegistryEntry } from "../src/providers/index.js";
import * as repos from "../src/store/repos.js";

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

/** Headers arrive lowercased through fetch, but do not depend on it. */
function header(headers: any, name: string): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return String(value);
  }
  return undefined;
}

const agent = new MockAgent();
setGlobalDispatcher(agent);
const chatgpt = agent.get("https://chatgpt.com");

/** Every request seen, with its parsed body. */
const seen: Array<{ path: string; method: string; body: any; headers: any }> = [];

/**
 * The catalogue in the shape the backend returns it: `slug` rather than `id`, and
 * a `visibility`/`priority` pair that decides what a picker shows and in what
 * order. `gpt-reserve` leads the raw payload and is hidden, which is the ordering
 * trap — taking the list as given would test a connection against it.
 */
const CATALOGUE = {
  models: [
    { slug: "gpt-reserve", display_name: "GPT-Reserve", visibility: "hide", priority: 3, minimal_client_version: "0.144.0" },
    { slug: "gpt-5.6-terra", display_name: "GPT-5.6-Terra", visibility: "list", priority: 7 },
    { slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", visibility: "list", priority: 8 },
    { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", priority: 12 },
    { slug: "gpt-5.4-mini", display_name: "GPT-5.4-Mini", visibility: "list", priority: 23 },
    { slug: "codex-auto-review", display_name: "Codex Auto Review", visibility: "hide", priority: 43 },
    // A duplicate and a nameless entry, neither of which should reach the list twice
    // or as an empty label.
    { slug: "gpt-5.5", display_name: "GPT-5.5 (again)", visibility: "list", priority: 12 },
    { slug: "gpt-5.3-bare", visibility: "list", priority: 30 },
  ],
};

/**
 * The version gate is not cosmetic: the backend filters by the version the client
 * claims and answers `{"models":[]}` to anything below 0.144.0 — which would look
 * exactly like an account with no models rather than a client that asked wrong.
 */
let catalogueStatus = 200;
chatgpt
  .intercept({ path: (path: string) => path.startsWith("/backend-api/codex/models"), method: "GET" })
  .reply((opts: any): { statusCode: number; data: any } => {
    seen.push({ path: opts.path, method: opts.method, body: null, headers: opts.headers });
    if (catalogueStatus !== 200) {
      return { statusCode: catalogueStatus, data: { detail: "catalogue unavailable" } };
    }
    const version = new URL(`https://chatgpt.com${opts.path}`).searchParams.get("client_version") ?? "0";
    const [major, minor] = version.split(".").map(Number);
    const gated = major > 0 || minor >= 144;
    return { statusCode: 200, data: gated ? CATALOGUE : { models: [] } };
  })
  .persist();

/** The ids this fake account is entitled to — everything in its own catalogue. */
const SERVED = new Set(CATALOGUE.models.map((m) => m.slug));

chatgpt
  .intercept({ path: "/backend-api/codex/responses", method: "POST" })
  .reply((opts: any) => {
    let body: any = null;
    try {
      body = opts.body ? JSON.parse(String(opts.body)) : null;
    } catch {
      body = String(opts.body);
    }
    seen.push({ path: opts.path, method: opts.method, body, headers: opts.headers });

    // Exactly the order the real backend validates in, and exactly its wording.
    if (body?.store !== false) {
      return { statusCode: 400, data: { detail: "Store must be set to false" } };
    }
    if (body?.session_id !== undefined) {
      return { statusCode: 400, data: { detail: "Unsupported parameter: session_id" } };
    }
    if (body?.stream !== true) {
      return { statusCode: 400, data: { detail: "Stream must be set to true" } };
    }
    for (const field of ["max_output_tokens", "temperature", "top_p", "user", "metadata", "truncation", "max_tool_calls", "top_logprobs"]) {
      if (body?.[field] !== undefined) {
        return { statusCode: 400, data: { detail: `Unsupported parameter: ${field}` } };
      }
    }
    if (!SERVED.has(body?.model)) {
      return {
        statusCode: 400,
        data: { detail: `The '${body?.model}' model is not supported when using Codex with a ChatGPT account.` },
      };
    }

    const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const sse =
      frame({ type: "response.created", response: { id: "resp_1", model: body.model } }) +
      frame({ type: "response.output_text.delta", output_index: 0, delta: "OK" }) +
      frame({ type: "response.completed", response: { id: "resp_1", model: body.model, usage: { input_tokens: 4, output_tokens: 1 } } });
    return {
      statusCode: 200,
      data: sse,
      responseOptions: { headers: { "content-type": "text/event-stream" } },
    };
  })
  .persist();

// ────────────────────────────────────────────────────────────────────────────────
// 1. The executor itself
// ────────────────────────────────────────────────────────────────────────────────

const codex = getExecutor("codex");
check("codex resolves to the specialised executor", codex instanceof CodexExecutor, codex.constructor.name);
check("and reads its own catalogue rather than the generic GET", codex.fetchModels !== Object.getPrototypeOf(Object.getPrototypeOf(codex)).fetchModels);

/**
 * The two error bodies a user actually hit, translated into something actionable.
 * `{"detail": …}` is the only shape this backend uses and the base parser has no
 * reason to know it, so both of these reached the dashboard as literal JSON.
 */
const reply = (detail: string) => new Response(JSON.stringify({ detail }), { status: 400 });

check(
  "the detail is unwrapped instead of shown as JSON",
  (await codex.parseError(reply("Store must be set to false"))) === "Store must be set to false"
);

const unsupportedModel = await codex.parseError(
  reply("The 'gpt-5' model is not supported when using Codex with a ChatGPT account.")
);
check("an unsupported model says where the real ids come from", /rescan/i.test(unsupportedModel), unsupportedModel);
check("and does not read as a credentials problem", !/sign in|api key/i.test(unsupportedModel));

/**
 * The conversation key the backend groups a prompt cache by.
 *
 * Nothing sent one before, so every turn of a conversation arrived anonymous.
 * It has to be derived from the part of the request that does not change
 * between turns, so all of a conversation's turns agree — and it must never
 * override one the caller chose.
 */
const turn = (extra: any[] = []) =>
  codex.transformRequest(
    "gpt-5.6",
    {
      model: "gpt-5.6",
      instructions: "You are terse.",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "First question" }] },
        ...extra,
      ],
      store: false,
      stream: true,
    },
    true,
    { apiKey: "k" } as any
  );
const turnOne = turn();
const turnTwo = turn([
  { type: "message", role: "assistant", content: [{ type: "output_text", text: "An answer" }] },
  { type: "message", role: "user", content: [{ type: "input_text", text: "Follow-up" }] },
]);
check(
  "a codex request carries a prompt cache key",
  typeof turnOne.prompt_cache_key === "string" && turnOne.prompt_cache_key.length > 0,
  String(turnOne.prompt_cache_key)
);
check(
  "and the key is the same for every turn of one conversation",
  turnOne.prompt_cache_key === turnTwo.prompt_cache_key,
  `${turnOne.prompt_cache_key} / ${turnTwo.prompt_cache_key}`
);
const otherConversation = codex.transformRequest(
  "gpt-5.6",
  {
    model: "gpt-5.6",
    instructions: "You are terse.",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "A different question" }] }],
    store: false,
    stream: true,
  },
  true,
  { apiKey: "k" } as any
);
check("a different conversation gets a different key", otherConversation.prompt_cache_key !== turnOne.prompt_cache_key);
check(
  "a caller's own key is left alone",
  codex.transformRequest(
    "gpt-5.6",
    { model: "gpt-5.6", instructions: "", input: [], prompt_cache_key: "caller-chosen", store: false },
    true,
    { apiKey: "k" } as any
  ).prompt_cache_key === "caller-chosen"
);
check("store is still pinned to false", turnOne.store === false);

const unsupportedParam = await codex.parseError(reply("Unsupported parameter: metadata"));
check("an unsupported parameter is named as a field, not a fault", /fixed set of fields/i.test(unsupportedParam), unsupportedParam);

// A body that is not `{detail}` still reads as it did before.
check(
  "an ordinary error body is untouched",
  (await codex.parseError(new Response(JSON.stringify({ error: { message: "nope" } }), { status: 400 }))) === "nope"
);
check(
  "and so does a body that is not JSON at all",
  (await codex.parseError(new Response("<html>gateway</html>", { status: 502 }))) === "<html>gateway</html>"
);

/**
 * The quota error, which is the one failure here that is nobody's mistake. The
 * backend says which plan and exactly when the limit lifts; the base parser drops
 * both, leaving "The usage limit has been reached" and no way to know whether that
 * means a minute or a fortnight.
 */
const quota = await codex.parseError(
  new Response(
    JSON.stringify({
      error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "free", resets_at: 1789635713 },
    }),
    { status: 429 }
  )
);
check("a quota failure names the plan and the reset time", /free plan/.test(quota) && /2026-09-17 \d\d:\d\d UTC/.test(quota), quota);
check(
  "a quota failure with no reset time still reads cleanly",
  (await codex.parseError(
    new Response(JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }), { status: 429 })
  )) === "The usage limit has been reached.",
  await codex.parseError(new Response(JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }), { status: 429 }))
);

// ────────────────────────────────────────────────────────────────────────────────
// 2. The catalogue
// ────────────────────────────────────────────────────────────────────────────────

const conn = repos.createConnection({
  provider: "codex",
  label: "codex-verify",
  authType: "oauth",
  // No expiry and no refresh token, so the OAuth pre-flight leaves it alone.
  credentials: { accessToken: "tok", idToken: undefined },
  // The stale list a connection created before the ids were corrected still holds.
  // Every one of these is a 400 on a ChatGPT account.
  models: [
    { id: "gpt-5-codex", name: "GPT-5 Codex" },
    { id: "gpt-5", name: "GPT-5" },
  ],
});

try {
  seen.length = 0;
  const scanned = await discoverModels(repos.getConnectionById(conn.id)!);
  const ids = scanned.models.map((m) => m.id);

  check("a scan reads the account catalogue", scanned.source === "provider", `${scanned.source} ${scanned.models.length}`);
  check("by GETting the models endpoint", seen.length === 1 && seen[0].method === "GET", `${seen.length} ${seen[0]?.method}`);
  check(
    "naming a client version the backend will answer for",
    /client_version=/.test(seen[0]?.path ?? "") && ids.length > 0,
    seen[0]?.path
  );
  check("the account id header is not required to list models", header(seen[0]?.headers, "authorization") === "Bearer tok");
  check("and no content-type is sent on a GET", header(seen[0]?.headers, "content-type") === undefined);

  check("slugs become model ids", ids.includes("gpt-5.6-terra") && ids.includes("gpt-5.4-mini"), ids.join(","));
  check("with the catalogue's display names", scanned.models.find((m) => m.id === "gpt-5.6-luna")?.name === "GPT-5.6-Luna");
  check("a slug with no display name keeps its id as the label", scanned.models.find((m) => m.id === "gpt-5.3-bare")?.name === "gpt-5.3-bare");
  check("a repeated slug is listed once", ids.filter((id) => id === "gpt-5.5").length === 1, ids.join(","));

  /**
   * Hidden entries are listed and switched off rather than dropped. They do serve
   * traffic — `gpt-reserve` answers — but a reserve model and the automatic review
   * model are not what a connection test should speak for or the balancer reach
   * for, and `gpt-reserve` is *first* in the payload's own order.
   */
  const off = (id: string) => scanned.models.find((m) => m.id === id)?.enabled === false;
  check("a hidden model is listed but off", ids.includes("gpt-reserve") && off("gpt-reserve"));
  check("as is the review model", ids.includes("codex-auto-review") && off("codex-auto-review"));
  check("the catalogue's own priority orders the list", ids[0] === "gpt-5.6-terra", ids.slice(0, 3).join(","));
  check("and disabled ones sink to the bottom", scanned.models.filter((m) => m.enabled === false).every((m) => ids.indexOf(m.id) >= ids.length - 2), ids.join(","));

  /**
   * A scan that fails must not wipe the list: the dashboard offers "Scan from
   * provider" on a connection that is already working.
   */
  catalogueStatus = 503;
  const failedScan = await discoverModels(repos.getConnectionById(conn.id)!);
  check("a failed scan falls back to the curated list", failedScan.source === "registry" && failedScan.models.length > 0, `${failedScan.source} ${failedScan.models.length}`);
  check("and says what went wrong", /503/.test(failedScan.error ?? ""), failedScan.error);
  catalogueStatus = 200;

  // ──────────────────────────────────────────────────────────────────────────────
  // 3. The connection test, from a stale list
  // ──────────────────────────────────────────────────────────────────────────────

  /**
   * The whole reported bug, end to end: a connection holding `gpt-5` fails, and
   * the failure it produces names a model rather than the account — so the test
   * refreshes the catalogue and tries again instead of reporting a broken
   * connection the user cannot diagnose.
   */
  seen.length = 0;
  const recovered = await testConnection(repos.getConnectionById(conn.id)!);
  check("the test recovers from a stale model list", recovered.success === true, recovered.error ?? String(recovered.status));
  check("and says it had to refresh the list", recovered.rescanned === true);
  check("landing on a model the account is served", recovered.model === "gpt-5.6-terra", String(recovered.model));
  check(
    "the stale id was tried first, then dropped from the store",
    seen[0]?.body?.model === "gpt-5-codex" && !repos.getConnectionById(conn.id)!.models.some((m) => m.id === "gpt-5-codex"),
    seen.map((s) => s.body?.model ?? "GET").join(" ")
  );
  check("exactly one recovery pass, not a loop over the catalogue", seen.filter((s) => s.method === "POST").length === 2, seen.filter((s) => s.method === "POST").length + " posts");

  /**
   * And what the upstream was actually sent. The mock rejects the same three
   * things the real backend does, so a pass here means the body is accepted for
   * the right reasons rather than because the fake was lenient.
   */
  const sent = seen.filter((s) => s.method === "POST").at(-1)?.body;
  check("store:false was sent", sent?.store === false, String(sent?.store));
  check("no session id was sent", sent?.session_id === undefined, String(sent?.session_id));
  check("the stream was asked for regardless of the client", sent?.stream === true);
  check("the conversation arrived as input", Array.isArray(sent?.input) && sent.input.length === 1, JSON.stringify(sent?.input).slice(0, 120));
  check("and instructions were not invented", sent?.messages === undefined);

  /**
   * A named model is the question being asked, so its verdict is the whole answer
   * — refreshing the list and answering about a different model would be a
   * different question. This is what the per-model test in the dashboard relies
   * on.
   */
  seen.length = 0;
  const named = await testConnection(repos.getConnectionById(conn.id)!, "gpt-5-codex");
  check("a named model is not silently swapped", named.success === false && named.model === "gpt-5-codex", `${named.status} ${named.model}`);
  check("and no rescan happens behind it", named.rescanned === undefined && seen.filter((s) => s.method === "GET").length === 0, seen.map((s) => s.method).join(","));
  check("the failure names the model, in the backend's own words", /not supported when using Codex/.test(named.error ?? ""), named.error);
  check("and the hint sends the user to the model list", /rescan|model list/i.test(named.hint ?? ""), named.hint);

  // A connection that is already current does not pay for a scan it does not need.
  seen.length = 0;
  const clean = await testConnection(repos.getConnectionById(conn.id)!);
  check("a healthy connection tests in one request", clean.success === true && seen.length === 1, `${seen.length} request(s)`);
  check("and reports no rescan", clean.rescanned === undefined);

  // ──────────────────────────────────────────────────────────────────────────────
  // 4. The curated list, which is what a brand-new connection tests against
  // ──────────────────────────────────────────────────────────────────────────────

  const curated = getRegistryEntry("codex")!.models;
  check(
    "the curated list holds no public OpenAI ids",
    curated.every((m) => !["gpt-5", "gpt-5-codex", "gpt-5.1", "codex-mini-latest"].includes(m.id)),
    curated.map((m) => m.id).join(",")
  );
  check(
    "every curated id is one the backend serves",
    curated.every((m) => SERVED.has(m.id)),
    curated.filter((m) => !SERVED.has(m.id)).map((m) => m.id).join(",") || "all served"
  );
  check("and the hidden ones ship switched off", curated.filter((m) => m.enabled === false).map((m) => m.id).join(",") === "gpt-reserve,codex-auto-review");
} finally {
  repos.deleteConnection(conn.id);
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exitCode = fail > 0 ? 1 : 0;
