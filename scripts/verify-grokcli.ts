/**
 * Regressions for Grok Build, whose failures all name the wrong cause.
 *
 * `cli-chat-proxy.grok.com` is the `grok` CLI's own backend, and three separate
 * things about it produce an error that reads as an account or billing problem
 * when it is really the model id:
 *
 *  - a model the subscription does not cover falls through to console billing the
 *    account has no credit on, so it answers `402 personal-team-blocked:spending-
 *    limit` / "You have run out of credits or need a Grok subscription" — on an
 *    account whose subscription is perfectly current.
 *  - a console model id (`grok-4`, `grok-code-fast-1`) does not exist here at all
 *    and answers `404 not-found`, which reads like a broken endpoint.
 *  - `GET /v1/models` under-reports: it advertises one model on an account that
 *    serves several, so a scan that took it literally would shrink a working
 *    connection to a single id.
 *
 * That combination is what made the same account work in another router and fail
 * here: the stored list held console ids nothing ever rescanned, and every message
 * pointed at the wallet instead of at the list.
 */
import { MockAgent, setGlobalDispatcher } from "undici";
import { getExecutor, GrokCliExecutor } from "../src/executors/index.js";
import { testConnection, discoverModels } from "../src/services/connectionTest.js";
import { getRegistryEntry } from "../src/providers/index.js";
import { enabledModels } from "../src/services/models.js";
import { translateRequest } from "../src/translate/index.js";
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
const proxy = agent.get("https://cli-chat-proxy.grok.com");

const seen: Array<{ path: string; method: string; body: any; headers: any }> = [];

/**
 * What each id does on a real subscription account, verified against the live
 * proxy. The point of the split is that `SERVED` is *larger* than what the
 * catalogue advertises and `BLOCKED` looks identical to an empty wallet.
 */
const SERVED = new Set(["grok-4.6", "grok-4.5", "grok-composer-2.5-fast"]);
const BLOCKED = new Set(["grok-build-0.1", "grok-4.3", "grok-3-mini", "grok-3-mini-fast"]);

/** And what `GET /v1/models` admits to: one entry, out of the three that work. */
let catalogueStatus = 200;
let catalogueBody: any = {
  object: "list",
  data: [
    {
      id: "grok-4.6",
      object: "model",
      model: "grok-4.6",
      name: "Grok 4.6",
      description: "SpaceXAI's latest frontier model",
      context_window: 500000,
      api_backend: "responses",
    },
  ],
};

proxy
  .intercept({ path: "/v1/models", method: "GET" })
  .reply((opts: any) => {
    seen.push({ path: opts.path, method: opts.method, body: null, headers: opts.headers });
    if (catalogueStatus !== 200) {
      return { statusCode: catalogueStatus, data: { code: "internal", error: "catalogue unavailable" } };
    }
    return { statusCode: 200, data: catalogueBody };
  })
  .persist();

proxy
  .intercept({ path: "/v1/responses", method: "POST" })
  .reply((opts: any) => {
    let body: any = null;
    try {
      body = opts.body ? JSON.parse(String(opts.body)) : null;
    } catch {
      body = String(opts.body);
    }
    seen.push({ path: opts.path, method: opts.method, body, headers: opts.headers });

    // The proxy's own validation, in its own wording.
    if (typeof body?.instructions !== "string") {
      return { statusCode: 400, data: { code: "invalid-request", error: "instructions is required" } };
    }
    for (const field of ["metadata", "previous_response_id", "prompt_cache_retention", "safety_identifier", "stream_options", "stop"]) {
      if (body?.[field] !== undefined) {
        return { statusCode: 400, data: { code: "invalid-request", error: `unknown field ${field}` } };
      }
    }
    if (BLOCKED.has(body?.model)) {
      return {
        statusCode: 402,
        data: {
          code: "personal-team-blocked:spending-limit",
          error:
            "You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok.",
        },
      };
    }
    if (!SERVED.has(body?.model)) {
      return {
        statusCode: 404,
        data: {
          code: "not-found",
          error: `The model ${body?.model} does not exist or your team does not have access to it.`,
        },
      };
    }

    const frame = (o: unknown) => `event: ${(o as any).type}\ndata: ${JSON.stringify(o)}\n\n`;
    const sse =
      frame({ type: "response.created", response: { id: "r1", model: body.model } }) +
      frame({ type: "response.output_text.delta", output_index: 0, delta: "OK" }) +
      frame({ type: "response.completed", response: { id: "r1", model: body.model, usage: { input_tokens: 4, output_tokens: 1 } } });
    return { statusCode: 200, data: sse, responseOptions: { headers: { "content-type": "text/event-stream" } } };
  })
  .persist();

// ────────────────────────────────────────────────────────────────────────────────
// 1. The executor
// ────────────────────────────────────────────────────────────────────────────────

const grok = getExecutor("grokcli");
check("grokcli resolves to the specialised executor", grok instanceof GrokCliExecutor, grok.constructor.name);
check("it forces streaming", grok.forcesStream() === true);
check("and speaks the responses dialect", grok.getFormat() === "openai-responses");
const strippedMetadata = grok.transformRequest(
  "grok-4.6",
  { instructions: "", input: [], metadata: { request_id: "test" }, stream: true },
  true,
  {} as any
);
check("unsupported metadata is removed", strippedMetadata.metadata === undefined, JSON.stringify(strippedMetadata));

/**
 * The reasoning default, which is the difference between a real answer and one
 * short sentence.
 *
 * The proxy is a coding agent's backend and applies `reasoning_effort: "high"`
 * of its own accord when the request says nothing, so the whole generation
 * budget went on hidden thinking and the caller saw the leftovers. The registry
 * entry now names a level, and the executor exposes it for the translate layer.
 */
check("the executor reports the reasoning default", grok.defaultReasoningEffort() === "low", String(grok.defaultReasoningEffort()));

const reasoned = translateRequest(
  { model: "grok-4.6", messages: [{ role: "user", content: "hi" }], stream: true },
  "openai",
  "openai-responses",
  grok.defaultReasoningEffort()
);
check("a routed chat request is given a reasoning level", reasoned.reasoning?.effort === "low", JSON.stringify(reasoned.reasoning));

/**
 * And a caller with an opinion keeps it. The default exists to fill silence,
 * not to overrule a client that asked for deep thinking on purpose.
 */
const overridden = translateRequest(
  { model: "grok-4.6", messages: [{ role: "user", content: "hi" }], stream: true, reasoning_effort: "high" },
  "openai",
  "openai-responses",
  grok.defaultReasoningEffort()
);
check("but a caller's own effort wins", overridden.reasoning?.effort === "high", JSON.stringify(overridden.reasoning));

const explicit = translateRequest(
  { model: "grok-4.6", messages: [{ role: "user", content: "hi" }], stream: true, reasoning: { effort: "xhigh" } },
  "openai",
  "openai-responses",
  grok.defaultReasoningEffort()
);
check("including a literal reasoning object", explicit.reasoning?.effort === "xhigh", JSON.stringify(explicit.reasoning));

/** Providers that name no default must not have one invented for them. */
check("codex sends no reasoning field of its own", getExecutor("codex").defaultReasoningEffort() === undefined);
const plain = translateRequest(
  { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
  "openai",
  "openai-responses",
  undefined
);
check("so an unset default leaves reasoning off the wire", plain.reasoning === undefined, JSON.stringify(plain.reasoning));

/**
 * Reasoning replay, which is the difference between an agent finishing and an
 * agent re-calling the same tool until its turn runs out.
 *
 * xAI's backend expects the assistant turn's `reasoning` items to be replayed
 * with its tool calls. An OpenAI-shaped client echoes only the call id and the
 * result, so the router caches the items against the call it minted and puts
 * them back here. Without this the model loses the thread it was on.
 */
{
  const replay = await import("../src/translate/reasoningReplay.js");
  replay.clearReasoningReplay();

  const reasoningItem = {
    type: "reasoning",
    id: "rs_1",
    encrypted_content: "ENCRYPTED-BLOB",
    summary: [{ type: "summary_text", text: "thinking" }],
  };

  // A turn comes back with a call and its reasoning.
  const turn = translateRequest(
    {
      model: "grok-4.6",
      input: [{ type: "message", role: "user", content: "list the files" }],
      tools: [{ type: "function", name: "list_dir", parameters: { type: "object", properties: {} } }],
      stream: true,
    },
    "openai",
    "openai-responses"
  );
  check("the translated request carries an input array", Array.isArray(turn.input), JSON.stringify(turn.input));

  replay.rememberReasoningReplay(["call_r1"], [reasoningItem]);

  // The client now replays that call with its result, which is what an agent does.
  const replayed = grok.transformRequest(
    "grok-4.6",
    {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "list the files" }] },
        { type: "function_call", call_id: "call_r1", name: "list_dir", arguments: "{}" },
        { type: "function_call_output", call_id: "call_r1", output: "a.ts b.ts" },
      ],
      stream: true,
    },
    true,
    {} as any
  );

  const types = replayed.input.map((item: any) => item.type);
  check(
    "a replayed turn gets its reasoning block back",
    types.includes("reasoning"),
    JSON.stringify(types)
  );
  check(
    "the reasoning block goes before the call it belongs to",
    types.indexOf("reasoning") < types.indexOf("function_call"),
    JSON.stringify(types)
  );
  check(
    "the reasoning payload is replayed verbatim",
    replayed.input.find((i: any) => i.type === "reasoning")?.encrypted_content === "ENCRYPTED-BLOB"
  );

  /**
   * The id the client echoes back is brouter's, not the upstream's.
   *
   * brouter renumbers the tool-call ids it hands a client, so a provider that
   * numbers its calls positionally per turn cannot give two calls one identity.
   * The reasoning is cached under the id the *upstream* used, so the lookup has
   * to see through the renumbered form or it misses — and an xAI backend that
   * requires the reasoning loses the thread, which an agent shows as the model
   * re-calling the same tool forever.
   */
  replay.rememberReasoningReplay(["call-2dc207c8"], [reasoningItem]);
  const viaRenumbered = replay.reasoningReplayFor(["toolu_br6y-call-2dc207c8"]);
  check(
    "reasoning is found through a renumbered call id",
    viaRenumbered.length === 1,
    `${viaRenumbered.length} item(s)`
  );

  // A client that already carries the reasoning must not be given a second copy,
  // which would present the turn as having reasoned twice.
  const selfCarried = grok.transformRequest(
    "grok-4.6",
    {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
        { type: "reasoning", id: "rs_1", encrypted_content: "ENCRYPTED-BLOB" },
        { type: "function_call", call_id: "call_r1", name: "list_dir", arguments: "{}" },
        { type: "function_call_output", call_id: "call_r1", output: "x" },
      ],
      stream: true,
    },
    true,
    {} as any
  );
  check(
    "a request that already carries the reasoning is not given a second copy",
    selfCarried.input.filter((i: any) => i.type === "reasoning").length === 1,
    JSON.stringify(selfCarried.input.map((i: any) => i.type))
  );

  // A call the router never issued has no reasoning to restore, and the request
  // must still go out unchanged rather than gaining an empty block.
  const foreign = grok.transformRequest(
    "grok-4.6",
    {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
        { type: "function_call", call_id: "call_never_seen", name: "list_dir", arguments: "{}" },
        { type: "function_call_output", call_id: "call_never_seen", output: "x" },
      ],
      stream: true,
    },
    true,
    {} as any
  );
  check(
    "an unknown call gains no reasoning block",
    !foreign.input.some((i: any) => i.type === "reasoning"),
    JSON.stringify(foreign.input.map((i: any) => i.type))
  );

  // A plain chat turn has no calls at all; nothing should be inserted.
  const plainTurn = grok.transformRequest(
    "grok-4.6",
    { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], stream: true },
    true,
    {} as any
  );
  check(
    "a turn with no tool calls is untouched",
    !plainTurn.input.some((i: any) => i.type === "reasoning"),
    JSON.stringify(plainTurn.input.map((i: any) => i.type))
  );

  replay.clearReasoningReplay();
}

/**
 * The advice on a 402, which is the whole reported bug in one string. It used to
 * name `grok-build-0.1` as the id to switch to — an id that 402s on this very
 * account, so following the advice produced the same error again.
 */
const blocked = await grok.parseError(
  new Response(
    JSON.stringify({
      code: "personal-team-blocked:spending-limit",
      error: "You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage.",
    }),
    { status: 402 }
  )
);
check("a 402 is explained as a model the plan does not cover", /does not cover this particular model/i.test(blocked), blocked);
check("and points at the scan rather than naming an id", /rescan/i.test(blocked) && !/grok-build-0\.1/.test(blocked), blocked);

const missing = await grok.parseError(
  new Response(JSON.stringify({ code: "not-found", error: "The model grok-4 does not exist or your team does not have access to it." }), { status: 404 })
);
check("a 404 says the console ids are not served here", /not the console's/i.test(missing), missing);

// ────────────────────────────────────────────────────────────────────────────────
// 2. The catalogue, which under-reports
// ────────────────────────────────────────────────────────────────────────────────

const conn = repos.createConnection({
  provider: "grokcli",
  label: "grok-verify",
  authType: "oauth",
  // No expiry and no refresh token, so the OAuth pre-flight leaves it alone.
  credentials: { accessToken: "xai-tok" },
  // Exactly the stale list the reported connection held: console ids, from before
  // the curated list was corrected, that nothing ever rescanned.
  models: [
    { id: "grok-4", name: "Grok 4" },
    { id: "grok-4-fast-reasoning", name: "Grok 4 Fast Reasoning" },
    { id: "grok-code-fast-1", name: "Grok Code Fast 1" },
  ],
});

try {
  seen.length = 0;
  const scanned = await discoverModels(repos.getConnectionById(conn.id)!);
  const ids = scanned.models.map((m) => m.id);

  check("a scan reads the proxy's catalogue", scanned.source === "provider", `${scanned.source} ${scanned.models.length}`);
  check("as JSON, not as a stream", header(seen[0]?.headers, "accept") === "application/json", header(seen[0]?.headers, "accept"));
  check("with the client-version header the proxy gates on", header(seen[0]?.headers, "x-grok-client-version") !== undefined, header(seen[0]?.headers, "x-grok-client-version"));
  check("and no conversation id on a catalogue listing", header(seen[0]?.headers, "x-grok-conv-id") === undefined);

  check("what the proxy advertises leads the list", ids[0] === "grok-4.6", ids.join(","));
  check("with its own display name", scanned.models[0]?.name === "Grok 4.6", scanned.models[0]?.name);

  /**
   * The curated list is folded in behind it. A scan decides membership, so taking
   * `GET /v1/models` literally would drop `grok-4.5` and `grok-composer-2.5-fast`
   * — both of which this account serves — leaving a working connection with one
   * model.
   */
  check("models the catalogue omits are kept", ids.includes("grok-4.5") && ids.includes("grok-composer-2.5-fast"), ids.join(","));
  check("with their curated on/off state", scanned.models.find((m) => m.id === "grok-build-0.1")?.enabled === false);
  check("and the stale console ids are gone", !ids.includes("grok-4") && !ids.includes("grok-code-fast-1"), ids.join(","));
  check("nothing is listed twice", new Set(ids).size === ids.length, ids.join(","));

  /**
   * An empty catalogue is a broken listing rather than an account with no models,
   * so it must not become the connection's list.
   */
  const before = catalogueBody;
  catalogueBody = { object: "list", data: [] };
  const empty = await discoverModels(repos.getConnectionById(conn.id)!);
  check("an empty catalogue falls back to the curated list", empty.source === "registry" && empty.models.length > 0, `${empty.source} ${empty.models.length}`);
  catalogueBody = before;

  catalogueStatus = 500;
  const failed = await discoverModels(repos.getConnectionById(conn.id)!);
  check("a failed scan falls back too", failed.source === "registry" && failed.models.length > 0, `${failed.source} ${failed.models.length}`);
  check("and says what went wrong", /500/.test(failed.error ?? ""), failed.error);
  catalogueStatus = 200;

  // ──────────────────────────────────────────────────────────────────────────────
  // 3. The connection test, from the stale list
  // ──────────────────────────────────────────────────────────────────────────────

  /**
   * The reported bug end to end. `grok-4` answers 404, which says nothing about the
   * account, so the test refreshes the catalogue and tries again rather than
   * reporting a connection that is in fact fine.
   */
  seen.length = 0;
  const recovered = await testConnection(repos.getConnectionById(conn.id)!);
  check("the test recovers from a stale model list", recovered.success === true, recovered.error ?? String(recovered.status));
  check("and says it had to refresh the list", recovered.rescanned === true);
  check("landing on a model the account is served", SERVED.has(recovered.model ?? ""), String(recovered.model));
  check("the stale id was tried first", seen.find((s) => s.method === "POST")?.body?.model === "grok-4", String(seen.find((s) => s.method === "POST")?.body?.model));
  check("exactly one recovery pass", seen.filter((s) => s.method === "POST").length === 2, `${seen.filter((s) => s.method === "POST").length} posts`);

  /** And the body that was accepted, since the mock rejects what the proxy rejects. */
  const sent = seen.filter((s) => s.method === "POST").at(-1)?.body;
  check("instructions are always present", typeof sent?.instructions === "string", JSON.stringify(sent?.instructions));
  check("a conversation id is assigned", typeof sent?.prompt_cache_key === "string" && sent.prompt_cache_key.length > 0);
  check(
    "and matches the header the proxy groups a session by",
    header(seen.filter((s) => s.method === "POST").at(-1)?.headers, "x-grok-conv-id") === sent?.prompt_cache_key
  );
  /**
   * The conversation id is also the proxy's prompt-cache key, so it must be the
   * same for the turns of one conversation and different across conversations.
   * A fresh UUID per request made every turn a cache miss.
   */
  const turnTwo = grok.transformRequest(
    "grok-4",
    {
      model: "grok-4",
      instructions: "You are terse.",
      input: [{ role: "user", content: "First question" }, { role: "assistant", content: "An answer" }],
      stream: true,
    },
    true,
    { apiKey: "k" } as any
  );
  const turnThree = grok.transformRequest(
    "grok-4",
    {
      model: "grok-4",
      instructions: "You are terse.",
      input: [
        { role: "user", content: "First question" },
        { role: "assistant", content: "An answer" },
        { role: "user", content: "Follow-up" },
      ],
      stream: true,
    },
    true,
    { apiKey: "k" } as any
  );
  const otherConversation = grok.transformRequest(
    "grok-4",
    {
      model: "grok-4",
      instructions: "You are terse.",
      input: [{ role: "user", content: "A different question" }],
      stream: true,
    },
    true,
    { apiKey: "k" } as any
  );
  check(
    "the conversation id is stable across turns of one conversation",
    turnTwo.prompt_cache_key === turnThree.prompt_cache_key,
    `${turnTwo.prompt_cache_key} / ${turnThree.prompt_cache_key}`
  );
  check(
    "and differs between conversations",
    otherConversation.prompt_cache_key !== turnTwo.prompt_cache_key
  );
  check(
    "a caller's own conversation id is respected",
    grok.transformRequest(
      "grok-4",
      { model: "grok-4", instructions: "", input: [], prompt_cache_key: "caller-chosen", stream: true },
      true,
      { apiKey: "k" } as any
    ).prompt_cache_key === "caller-chosen"
  );

  check("the stream was asked for regardless of the client", sent?.stream === true);
  check("the rejected continuation fields are gone", ["metadata", "previous_response_id", "prompt_cache_retention", "safety_identifier", "stream_options", "stop"].every((f) => sent?.[f] === undefined));

  /**
   * The version gate, asserted on the headers of a real request rather than on
   * the registry literal the admin suite reads.
   *
   * cli-chat-proxy refuses a client below its floor with `HTTP 426` and a message
   * naming the version we sent — which is what a stale pin looks like from the
   * outside: every Grok model failing, with an error that reads like an account
   * problem rather than a header one. Checked in both places the proxy reads the
   * version from, because a `x-grok-client-version` that disagrees with the
   * `xai-grok-workspace/<v>` User-Agent is its own rejection.
   */
  const sentHeaders = seen.filter((s) => s.method === "POST").at(-1)?.headers;
  const sentVersion = header(sentHeaders, "x-grok-client-version");
  const parts = (sentVersion ?? "").split(".").map(Number);

  check(
    "a real request clears the proxy's version floor",
    parts.length === 3 && parts.every(Number.isFinite) &&
      (parts[0] > 1 || (parts[0] === 1 && parts[1] >= 0 && parts[2] >= 13)),
    sentVersion
  );
  check(
    "and the User-Agent claims that same version",
    header(sentHeaders, "user-agent") === `xai-grok-workspace/${sentVersion}`,
    header(sentHeaders, "user-agent")
  );

  /**
   * A 402 recovers the same way, and this is the case the old advice made
   * unsolvable: it told the user to pick the id that produced it.
   */
  repos.updateConnection(conn.id, { models: [{ id: "grok-build-0.1", name: "Grok Build 0.1" }] });
  seen.length = 0;
  const fromBlocked = await testConnection(repos.getConnectionById(conn.id)!);
  check("a 402 on an uncovered model also recovers", fromBlocked.success === true && fromBlocked.rescanned === true, fromBlocked.error ?? String(fromBlocked.status));
  check("and does not land back on the blocked id", fromBlocked.model !== "grok-build-0.1", String(fromBlocked.model));

  /** A named model is the question being asked; its verdict is the whole answer. */
  seen.length = 0;
  const named = await testConnection(repos.getConnectionById(conn.id)!, "grok-3-mini");
  check("a named model is not silently swapped", named.success === false && named.model === "grok-3-mini", `${named.status} ${named.model}`);
  check("and no rescan happens behind it", named.rescanned === undefined && !seen.some((s) => s.method === "GET"), seen.map((s) => s.method).join(","));
  check("the hint sends the user to the model list, not to a billing page", /rescan|model/i.test(named.hint ?? ""), named.hint);

  // ──────────────────────────────────────────────────────────────────────────────
  // 4. The curated list, which a brand-new connection tests against
  // ──────────────────────────────────────────────────────────────────────────────

  const curated = getRegistryEntry("grokcli")!.models;
  check(
    "the curated list holds no console ids",
    curated.every((m) => !["grok-4", "grok-4-fast-reasoning", "grok-4-fast-non-reasoning", "grok-code-fast-1"].includes(m.id)),
    curated.map((m) => m.id).join(",")
  );
  check("it leads with the one id the proxy advertises", curated[0]?.id === "grok-4.6", curated[0]?.id);
  check(
    "every enabled id is one the account is served",
    enabledModels(curated).every((m) => SERVED.has(m.id)),
    enabledModels(curated).map((m) => m.id).join(",")
  );
  check(
    "and the ones a plan may not cover ship switched off",
    curated.filter((m) => m.enabled === false).every((m) => BLOCKED.has(m.id)) && curated.some((m) => m.enabled === false),
    curated.filter((m) => m.enabled === false).map((m) => m.id).join(",")
  );
  check(
    "so a fresh connection's test picks a model that works",
    SERVED.has(enabledModels(curated)[0]?.id ?? ""),
    enabledModels(curated)[0]?.id
  );
} finally {
  repos.deleteConnection(conn.id);
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exitCode = fail > 0 ? 1 : 0;
