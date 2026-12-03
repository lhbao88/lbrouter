/**
 * Regressions for Gemini CLI, which reaches Gemini through the Code Assist API
 * rather than the public one.
 *
 * Four things differ from every other Gemini path and each fails in a way that
 * is hard to read from the outside:
 *
 *  - the method is part of the URL and the model is part of the body. Inheriting
 *    the base URL builder would produce `…/v1internal/{model}:generateContent`,
 *    a 404 with no hint that the model was misplaced.
 *  - the payload is nested under `request`, next to the Cloud project the
 *    account's entitlement hangs off. That project is not something a user
 *    knows, so it is discovered — and a discovery that runs per request instead
 *    of per token turns one round trip into three on every call.
 *  - the reply is nested under `response`. Left wrapped, the translate layer
 *    finds no `candidates` and every reply is silently empty.
 *  - traffic and account questions go to *different hosts*, and the failure when
 *    they are confused is a 429 that reads like an exhausted quota.
 *
 * The network is faked with undici's MockAgent: the hosts are fixed and the point
 * is to assert exactly what reaches each of them.
 */
import { MockAgent, setGlobalDispatcher } from "undici";
import { getExecutor, GeminiCliExecutor } from "../src/executors/index.js";
import { clearGeminiCliProjectCache } from "../src/executors/geminicli.js";
import { transformGeminiStream } from "../src/translate/stream.js";
import * as repos from "../src/store/repos.js";
import { testConnection, discoverModels } from "../src/services/connectionTest.js";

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

const agent = new MockAgent();
setGlobalDispatcher(agent);
/**
 * Two pools, because the split is the thing under test.
 *
 * `cloudcode-pa` answers generate/stream for a personal account with a bare 429
 * — no `error.details`, and the catalogue reports the quota untouched — so
 * traffic goes to `daily-cloudcode-pa` while `loadCodeAssist`/`onboardUser` stay
 * on the plain host, matching Antigravity. A request that lands on the wrong pool
 * here has no interceptor and throws, which is the assertion.
 */
const daily = agent.get("https://daily-cloudcode-pa.googleapis.com");
const cloudcode = agent.get("https://cloudcode-pa.googleapis.com");

/** Every request seen, by method name, with its parsed body and the host it hit. */
const seen: Array<{ host: string; path: string; method: string; body: any; headers: any }> = [];
function recorder(host: string) {
  return (opts: any) => {
    let body: any = null;
    try {
      body = opts.body ? JSON.parse(String(opts.body)) : null;
    } catch {
      body = String(opts.body);
    }
    seen.push({ host, path: opts.path, method: opts.method, body, headers: opts.headers });
  };
}
const record = recorder("cloudcode-pa");
const recordDaily = recorder("daily-cloudcode-pa");
const calls = (method: string) => seen.filter((s) => s.path.startsWith(`/v1internal:${method}`));

/** What the account looks like to loadCodeAssist; the scenarios below change it. */
let loadReply: any = {
  currentTier: { id: "free-tier" },
  cloudaicompanionProject: "managed-project-1",
};
let loadStatus = 200;
let onboardPolls = 0;

cloudcode
  .intercept({ path: "/v1internal:loadCodeAssist", method: "POST" })
  .reply((opts: any) => {
    record(opts);
    if (loadStatus !== 200) {
      return { statusCode: loadStatus, data: { error: { code: loadStatus, message: "Request had invalid authentication credentials" } } };
    }
    return { statusCode: 200, data: loadReply };
  })
  .persist();

cloudcode
  .intercept({ path: "/v1internal:onboardUser", method: "POST" })
  .reply((opts: any) => {
    record(opts);
    // A real onboarding is a long-running operation that is not done yet.
    return { statusCode: 200, data: { name: "operations/onboard-1", done: false } };
  })
  .persist();

cloudcode
  .intercept({ path: "/v1internal/operations/onboard-1", method: "GET" })
  .reply((opts: any) => {
    record(opts);
    onboardPolls++;
    return {
      statusCode: 200,
      data:
        onboardPolls < 2
          ? { name: "operations/onboard-1", done: false }
          : { name: "operations/onboard-1", done: true, response: { cloudaicompanionProject: { id: "onboarded-project" } } },
    };
  })
  .persist();

let generateStatus = 200;
let mislabelSse = false;
let generateError: { message: string; status: string; details?: any[] } = { message: "quota exceeded for this project", status: "RESOURCE_EXHAUSTED" };
daily
  .intercept({ path: "/v1internal:generateContent", method: "POST" })
  .reply((opts: any): { statusCode: number; data: any } => {
    recordDaily(opts);
    if (generateStatus !== 200) {
      return {
        statusCode: generateStatus,
        data: { error: { code: generateStatus, ...generateError } },
      };
    }
    return {
      statusCode: 200,
      data: {
        response: {
          candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
          modelVersion: "gemini-2.5-flash",
        },
        traceId: "trace-1",
      },
    };
  })
  .persist();

daily
  .intercept({ path: "/v1internal:streamGenerateContent?alt=sse", method: "POST" })
  .reply((opts: any) => {
    recordDaily(opts);
    const frame = (o: unknown) => `data: ${JSON.stringify(o)}\r\n\r\n`;
    const body =
      frame({ response: { candidates: [{ content: { parts: [{ text: "Hel" }] } }] }, traceId: "t" }) +
      frame({ response: { candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } }, traceId: "t" });
    return {
      statusCode: 200,
      data: body,
      // `mislabelSse` reproduces the reported case: an SSE body served with a
      // JSON content-type (or none). The unwrap layer must sniff the body rather
      // than trust the header, or it routes the stream to the JSON path, fails to
      // strip the `{response:{…}}` wrapper, and the reply comes out blank.
      responseOptions: {
        headers: mislabelSse
          ? { "content-type": "application/json", "content-length": String(body.length) }
          : { "content-type": "text/event-stream", "content-length": String(body.length) },
      },
    };
  })
  .persist();

/**
 * The catalogue, in the shape Google actually returns: a map keyed by model id,
 * plus separate lists classifying which ids are for inline completion, image
 * generation, transcription, and which are superseded.
 */
let catalogueReply: any = {
  models: {
    "gemini-2.5-flash": { displayName: "Gemini 2.5 Flash", maxTokens: 1048576 },
    "gemini-3.8-flash-high": { displayName: "Gemini 3.8 Flash (High)", recommended: true },
    "gemini-3.8-flash-low": { displayName: "Gemini 3.8 Flash (Low)", recommended: true },
    "gemini-3.1-flash-image": { displayName: "Gemini 3.1 Flash Image" },
    "gemini-3.1-pro-high": { displayName: "Gemini 3.1 Pro (High)", recommended: true },
    "gemini-2.5-pro": { displayName: "Gemini 2.5 Pro", recommended: true },
    "claude-sonnet-4-6": { displayName: "Claude Sonnet 4.6 (Thinking)", recommended: true },
    // No display name, no published classification: an editor-internal model.
    tab_flash_lite_preview: { maxTokens: 16384 },
    chat_20706: { maxTokens: 16384 },
    "models/proactive-observer-v10": { displayName: "Observer" },
  },
  defaultAgentModelId: "gemini-3.8-flash-high",
  tabModelIds: ["chat_20706"],
  imageGenerationModelIds: ["gemini-3.1-flash-image"],
  audioTranscriptionModelIds: ["models/proactive-observer-v10"],
  deprecatedModelIds: { "gemini-3.1-pro-high": { newModelId: "gemini-pro-agent" } },
};
let catalogueStatus = 200;

daily
  .intercept({ path: "/v1internal:fetchAvailableModels", method: "POST" })
  .reply((opts: any) => {
    recordDaily(opts);
    if (catalogueStatus !== 200) {
      return { statusCode: catalogueStatus, data: { error: { code: catalogueStatus, message: "catalogue unavailable" } } };
    }
    return { statusCode: 200, data: catalogueReply };
  })
  .persist();

/**
 * A third host, for the baseUrl override. A user who points this connection at a
 * mirror or a regional endpoint must have its catalogue scanned there too, and
 * the RPC-shaped URL is the trap: appending `/models` to `…/v1internal` — which
 * is what every other provider needs — produces a 404 and a scan that silently
 * falls back to the curated list.
 */
const mirror = agent.get("https://gcli-mirror.test");
const recordMirror = recorder("mirror");
mirror
  .intercept({ path: "/v1internal:fetchAvailableModels", method: "POST" })
  .reply((opts: any) => {
    recordMirror(opts);
    return { statusCode: 200, data: { models: { "mirror-model": { displayName: "Mirror Model" } } } };
  })
  .persist();

const executor = getExecutor("geminicli");
const credentials = { accessToken: "ya29.verify-token", refreshToken: "1//refresh" };

// ────────────────────────────────────────────────────────────────────────────────
// 1. Wiring
// ────────────────────────────────────────────────────────────────────────────────

check("geminicli resolves to the specialised executor", executor instanceof GeminiCliExecutor, executor.constructor.name);
check("geminicli speaks the gemini format", executor.getFormat() === "gemini");
check("geminicli does not force streaming", executor.forcesStream() === false);

/**
 * The client version is a per-model gate, and being below it is indistinguishable
 * from an exhausted quota — the reported bug: a fresh account whose test passes,
 * then answers "Resource has been exhausted (e.g. check quota)" the moment a
 * gated model is used. The reference client refuses models to anything below
 * 2.23.0; the identity must carry a version at or above that floor or a request
 * for a newer model 429s on an account that has spent nothing.
 */
{
  const headers: any = executor.buildHeaders({ accessToken: "t" }, false);
  const ua = String(headers["User-Agent"] ?? "");
  const version = Number(ua.match(/antigravity\/hub\/(\d+\.\d+\.\d+)/)?.[1]?.split(".")[0] ?? 0);
  check("the User-Agent presents Antigravity's identity", /^antigravity\/hub\//.test(ua), ua);
  check("with a version at or above the 2.23.0 model-gate floor", version >= 2 && /\/2\.(2[3-9]|[3-9]\d)\./.test(ua), ua);
  check("and advertises the aidev_client metadata the real client sends", /\(aidev_client;/.test(ua), ua);
}

// ────────────────────────────────────────────────────────────────────────────────
// 2. URL shape — method on the base, model nowhere in the path, traffic on daily
// ────────────────────────────────────────────────────────────────────────────────

const plainUrl = executor.buildUrl("gemini-2.5-flash", false);
const streamUrl = executor.buildUrl("gemini-2.5-flash", true);
check("a plain request targets :generateContent", plainUrl === "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent", plainUrl);
check("a stream targets :streamGenerateContent with SSE framing", streamUrl === "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse", streamUrl);
/**
 * The plain host is not merely a different spelling: it answers a personal
 * account's generate call with `429 RESOURCE_EXHAUSTED` on a quota that
 * `fetchAvailableModels` simultaneously reports as untouched, which surfaced as
 * every model on the connection failing its test with "out of quota".
 */
check("traffic does not go to the host that refuses consumer accounts", !plainUrl.startsWith("https://cloudcode-pa."), plainUrl);
check("the model is not a path segment", !plainUrl.includes("gemini-2.5-flash") && !plainUrl.includes("{model}"));
const overridden = executor.buildUrl("m", false, "https://cloudcode-pa.example.test/v1internal/");
check("a base url override keeps the method shape", overridden === "https://cloudcode-pa.example.test/v1internal:generateContent", overridden);

// ────────────────────────────────────────────────────────────────────────────────
// 3. Project discovery
// ────────────────────────────────────────────────────────────────────────────────

clearGeminiCliProjectCache();
seen.length = 0;

const prepared = await executor.prepareCredentials(credentials, null);
check("an onboarded account is resolved with one call", calls("loadCodeAssist").length === 1 && calls("onboardUser").length === 0, `${seen.length} call(s)`);
/**
 * And asked of the plain host, not the one traffic uses. Both answer the same
 * tier and project for the same token; following Antigravity's own split is the
 * only correctness check available for an internal API, and the interceptors are
 * per host, so a request that drifts to the other one throws rather than passing.
 */
check("the account pre-flight goes to the plain host", calls("loadCodeAssist")[0]?.host === "cloudcode-pa", String(calls("loadCodeAssist")[0]?.host));
check("the discovered project rides on the credentials", prepared.providerSpecificData?.projectId === "managed-project-1", String(prepared.providerSpecificData?.projectId));
check("the access token is sent as a bearer", String(calls("loadCodeAssist")[0]?.headers?.authorization ?? calls("loadCodeAssist")[0]?.headers?.Authorization) === "Bearer ya29.verify-token");
check("the stored credentials are not mutated", credentials.accessToken === "ya29.verify-token" && !("providerSpecificData" in credentials));

// Per token, not per request: three concurrent first requests make one round trip.
clearGeminiCliProjectCache();
seen.length = 0;
await Promise.all([1, 2, 3].map(() => executor.prepareCredentials(credentials, null)));
check("concurrent first requests share one discovery", calls("loadCodeAssist").length === 1, `${calls("loadCodeAssist").length} call(s)`);
await executor.prepareCredentials(credentials, null);
check("a later request uses the cache", calls("loadCodeAssist").length === 1, `${calls("loadCodeAssist").length} call(s)`);

// A different token is a different account, and must not inherit the project.
await executor.prepareCredentials({ accessToken: "ya29.other" }, null);
check("a different token is resolved separately", calls("loadCodeAssist").length === 2, `${calls("loadCodeAssist").length} call(s)`);

// A stored project wins without a round trip — the Workspace escape hatch.
seen.length = 0;
const preset = await executor.prepareCredentials(
  { accessToken: "ya29.workspace", providerSpecificData: { projectId: "my-ws-project" } },
  null
);
check("a stored project id skips discovery", seen.length === 0 && preset.providerSpecificData?.projectId === "my-ws-project", `${seen.length} call(s)`);

// A brand-new account: no tier yet, so it is onboarded and the LRO polled.
clearGeminiCliProjectCache();
seen.length = 0;
onboardPolls = 0;
loadReply = { allowedTiers: [{ id: "free-tier", isDefault: true }] };
const fresh = await executor.prepareCredentials({ accessToken: "ya29.newbie" }, null);
check("a new account is onboarded", calls("onboardUser").length === 1, `${calls("onboardUser").length} call(s)`);
check("the free tier names no project in the onboarding request", calls("onboardUser")[0]?.body?.tierId === "free-tier" && !("cloudaicompanionProject" in (calls("onboardUser")[0]?.body ?? {})), JSON.stringify(calls("onboardUser")[0]?.body));
check("the operation is polled until done", onboardPolls === 2, `${onboardPolls} poll(s)`);
check("the onboarded project is adopted", fresh.providerSpecificData?.projectId === "onboarded-project", String(fresh.providerSpecificData?.projectId));

// An account the API will not serve must say why, in the API's words.
clearGeminiCliProjectCache();
loadReply = { currentTier: { id: "standard-tier" }, ineligibleTiers: [{ reasonMessage: "Workspace admin has disabled Gemini" }] };
let ineligible: any;
try {
  await executor.prepareCredentials({ accessToken: "ya29.blocked" }, null);
} catch (e) {
  ineligible = e;
}
check("an ineligible account fails with the provider's reason", /Workspace admin has disabled Gemini/.test(ineligible?.message ?? ""), ineligible?.message);

loadReply = { currentTier: { id: "free-tier" }, cloudaicompanionProject: "managed-project-1" };

// ────────────────────────────────────────────────────────────────────────────────
// 4. Body wrapper
// ────────────────────────────────────────────────────────────────────────────────

const wrapped = executor.transformRequest(
  "gemini-2.5-flash",
  { model: "ignored", stream: true, contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 8 } },
  true,
  { accessToken: "t", providerSpecificData: { projectId: "proj-x" } }
);
check("the model moves into the body", wrapped.model === "gemini-2.5-flash", String(wrapped.model));
check("the project is sent alongside it", wrapped.project === "proj-x", String(wrapped.project));
check("the gemini payload is nested under request", Array.isArray(wrapped.request?.contents) && wrapped.request.generationConfig?.maxOutputTokens === 8);
check("model and stream do not leak into the nested request", !("model" in wrapped.request) && !("stream" in wrapped.request), Object.keys(wrapped.request).join(","));
/**
 * The request opts into the account's Google One AI subscription credits.
 *
 * Without this the backend only ever draws the free Code Assist quota, and a
 * subscription-only or newer model answers the same bare `429 RESOURCE_EXHAUSTED`
 * a genuinely out-of-quota account would — the "test passes, use is exhausted on
 * a fresh account" report. The reference client writes exactly this field.
 */
check(
  "the request enables Google One AI credits",
  Array.isArray(wrapped.enabledCreditTypes) && wrapped.enabledCreditTypes[0] === "GOOGLE_ONE_AI",
  JSON.stringify(wrapped.enabledCreditTypes)
);
const noProject = executor.transformRequest("m", { contents: [] }, false, { accessToken: "t" });
check("no project means no project field, not an empty one", !("project" in noProject), Object.keys(noProject).join(","));

/**
 * A Claude Code system prompt is refused by Google with a bare 429; vendor names
 * in the instruction are disguised with an invisible joiner before sending. See
 * translate/obfuscate. The word survives for the model, the filter does not see
 * it, and a benign instruction is untouched.
 */
{
  const { obfuscateVendorNames, obfuscateSystemInstruction, CGJ } = await import("../src/translate/obfuscate.js");
  const out = obfuscateVendorNames("You are Claude Code, Anthropic's official CLI");
  check("a vendor name is disguised with a joining character", out.includes(CGJ) && !/You are Claude\b/.test(out), JSON.stringify(out));
  check("the disguised word still reads as the name once joiners are stripped", out.replace(new RegExp(CGJ, "g"), "") === "You are Claude Code, Anthropic's official CLI");
  check("an instruction that names no vendor is unchanged", obfuscateVendorNames("You are a helpful coding agent.") === "You are a helpful coding agent.");

  // The executor rewrites the nested systemInstruction, not the rest of the payload.
  const instr = executor.transformRequest(
    "gemini-4-hydrogen-high",
    { contents: [{ role: "user", parts: [{ text: "hi" }] }], systemInstruction: { parts: [{ text: "You are Claude Code, Anthropic's official CLI for coding." }] } },
    false,
    { accessToken: "t", providerSpecificData: { projectId: "p" } }
  );
  check("the wired payload's system instruction is disguised", /C͏laude/.test(instr.request.systemInstruction.parts[0].text), instr.request.systemInstruction.parts[0].text);
  check("the wire still carries the standard envelope", instr.enabledCreditTypes?.[0] === "GOOGLE_ONE_AI" && Array.isArray(instr.request.contents));
}

// ────────────────────────────────────────────────────────────────────────────────
// 5. Response unwrapping
// ────────────────────────────────────────────────────────────────────────────────

clearGeminiCliProjectCache();
seen.length = 0;
const reply = await executor.execute(
  "gemini-2.5-flash",
  { contents: [{ role: "user", parts: [{ text: "Say OK" }] }], stream: false },
  credentials,
  null
);
check("a plain request reaches :generateContent", calls("generateContent").length === 1, `${calls("generateContent").length} call(s)`);
check("on the host that serves consumer accounts", calls("generateContent")[0]?.host === "daily-cloudcode-pa", String(calls("generateContent")[0]?.host));
check("with the project discovered for it", calls("generateContent")[0]?.body?.project === "managed-project-1", String(calls("generateContent")[0]?.body?.project));
check("the request is wrapped on the wire", Array.isArray(calls("generateContent")[0]?.body?.request?.contents));
const unwrapped = (await reply.json()) as any;
check("the reply is a plain gemini response", unwrapped.candidates?.[0]?.content?.parts?.[0]?.text === "OK", JSON.stringify(unwrapped).slice(0, 80));
check("the wrapper is gone", !("response" in unwrapped) && !("traceId" in unwrapped));
check("usage survives the unwrap", unwrapped.usageMetadata?.totalTokenCount === 4);
check("a re-encoded body carries no stale content-length", reply.headers.get("content-length") === null, String(reply.headers.get("content-length")));

const streamed = await executor.execute(
  "gemini-2.5-flash",
  { contents: [{ role: "user", parts: [{ text: "Say hello" }] }], stream: true },
  credentials,
  null
);
check("a stream reaches :streamGenerateContent?alt=sse", calls("streamGenerateContent").length === 1);
let text = "";
let usage: any = null;
for await (const chunk of transformGeminiStream(streamed, (u) => (usage = u))) {
  for (const line of chunk.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    text += JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? "";
  }
}
check("the translate layer reads the unwrapped stream", text === "Hello", JSON.stringify(text));
check("streamed usage survives too", usage?.promptTokens === 3 && usage?.completionTokens === 2, JSON.stringify(usage));

// The reported failure mode: the same SSE body served with a JSON content-type.
// The unwrap layer must sniff the body, strip the wrapper, and still produce a
// readable stream — not a blank reply.
mislabelSse = true;
const mislabeled = await executor.execute(
  "gemini-2.5-flash",
  { contents: [{ role: "user", parts: [{ text: "Say hello" }] }], stream: true },
  credentials,
  null
);
let misText = "";
for await (const chunk of transformGeminiStream(mislabeled)) {
  for (const line of chunk.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    misText += JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? "";
  }
}
check("an SSE body mislabeled as JSON is still unwrapped", misText === "Hello", JSON.stringify(misText));
mislabelSse = false;

// A failure body must arrive as Google sent it, so parseError finds the message.
generateStatus = 429;
const failed = await executor.execute("gemini-2.5-flash", { contents: [], stream: false }, credentials, null);
check("a failure keeps its status", failed.status === 429, String(failed.status));
const parsed = await executor.parseError(failed);
check("and its original error message", /quota exceeded/.test(parsed), parsed);

/**
 * A 429's cause lives in `error.details`, not its message — every cause reads the
 * same "Resource has been exhausted (e.g. check quota)". The executor writes the
 * reason detail to stdout so a surviving 429 is diagnosable. The body still has
 * to reach parseError intact (asserted above), so this is a pure side channel.
 */
generateStatus = 429;
const warn = console.warn;
const logged: string[] = [];
console.warn = (...args: any[]) => logged.push(args.join(" "));
try {
  await executor.execute("gemini-3-flash", { contents: [{ role: "user", parts: [{ text: "hi" }] }], stream: false }, credentials, null);
} finally {
  console.warn = warn;
}
check("a 429 logs its reason and details to stdout", logged.some((l) => /\[geminicli\] 429 on gemini-3-flash/.test(l) && /RESOURCE_EXHAUSTED/.test(l)), logged.join(" || ").slice(0, 200));

/**
 * The reason a 429 gives must reach the Error column too, not only stdout.
 *
 * `QuotaFailure` naming a specific id, a per-minute `RATE_LIMIT_EXCEEDED` and a
 * real `QUOTA_EXHAUSTED` all carry the same message; the dashboard showed the
 * four generic words for all three. parseError folds the machine reason into the
 * text so the Usage log distinguishes "I am not entitled to this model" from
 * "I am out of quota".
 */
generateStatus = 429;
generateError = {
  message: "Resource has been exhausted (e.g. check quota).",
  status: "RESOURCE_EXHAUSTED",
  details: [
    { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerMinutePerProject" }] },
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED", domain: "cloudcode-pa.googleapis.com" },
  ],
};
{
  const r = await executor.execute("gemini-4-hydrogen-high", { contents: [{ role: "user", parts: [{ text: "hi" }] }], stream: false }, credentials, null);
  const msg = await executor.parseError(r);
  check("the 429 reason is folded into the reported error", /RATE_LIMIT_EXCEEDED/.test(msg), msg);
  check("and the original message is kept", /Resource has been exhausted/.test(msg), msg);
}
generateStatus = 200;
generateError = { message: "quota exceeded for this project", status: "RESOURCE_EXHAUSTED" };

// ────────────────────────────────────────────────────────────────────────────────
// 6. Through the connection test and model scan
// ────────────────────────────────────────────────────────────────────────────────

const conn = repos.createConnection({
  provider: "geminicli",
  label: "gcli-verify",
  authType: "oauth",
  credentials: { accessToken: "ya29.conn", refreshToken: "1//r", expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
  proxyIds: [],
  proxyStrategy: "none",
  enabled: true,
  cooldownUntil: null,
  lastError: null,
  weight: 1,
  priority: 0,
  models: [],
});

try {
  clearGeminiCliProjectCache();
  seen.length = 0;
  const result = await testConnection(conn);
  check("the connection test passes end to end", result.success === true, result.error ?? `${result.status} ${result.model}`);
  /**
   * And on an id that actually answers.
   *
   * The curated list used to lead with `gemini-2.5-pro`, which the catalogue
   * advertises and recommends and which answers `503 No capacity available` every
   * time — so a perfectly good connection failed its own test on the first model
   * it tried. The list now leads with the catalogue's own default agent model.
   */
  check("using the model Antigravity itself defaults to", result.model === "gemini-3.8-flash-high", String(result.model));

  /**
   * The probe body has to be Gemini-shaped.
   *
   * testConnection used to hand the executor an OpenAI `{messages:[…]}` payload
   * directly, which for this format survives transformRequest untouched and
   * reaches generateContent as an unknown field: `Invalid JSON payload received.
   * Unknown name "messages" at 'request'`. A connection serving real traffic
   * perfectly then failed its own test, so the probe now goes through the same
   * translation the gateway uses.
   */
  const probe = calls("generateContent").at(-1)?.body?.request;
  check(
    "the test probe is translated into a gemini body",
    Array.isArray(probe?.contents) && probe.contents[0]?.parts?.[0]?.text === "Say OK",
    JSON.stringify(probe).slice(0, 120)
  );
  check(
    "and carries no chat-completions fields the schema rejects",
    probe !== undefined && !("messages" in probe) && !("model" in probe) && !("stream" in probe),
    Object.keys(probe ?? {}).join(",")
  );

  /**
   * The model scan, which for this provider is a POST rather than a GET.
   *
   * Code Assist has no `GET /models`, so the generic scan could only ever return
   * the curated list — and that list goes stale fast: Google ships `gemini-3.x`
   * ids monthly and the free tier's set is account-specific. The catalogue is also
   * the only place that says which ids are not chat models at all.
   */
  seen.length = 0;
  const scanned = await discoverModels(conn);
  const ids = scanned.models.map((m) => m.id);
  check("a model scan reads the account catalogue", scanned.source === "provider", `${scanned.source} ${scanned.models.length}`);
  check("by POSTing to :fetchAvailableModels", calls("fetchAvailableModels").length === 1 && calls("fetchAvailableModels")[0]?.method === "POST", `${calls("fetchAvailableModels").length} ${calls("fetchAvailableModels")[0]?.method}`);
  check("naming the account's project", calls("fetchAvailableModels")[0]?.body?.project === "managed-project-1", JSON.stringify(calls("fetchAvailableModels")[0]?.body));
  check("on the traffic host", calls("fetchAvailableModels")[0]?.host === "daily-cloudcode-pa", String(calls("fetchAvailableModels")[0]?.host));
  check("the map keyed by id becomes a list", ids.includes("gemini-2.5-flash") && ids.includes("claude-sonnet-4-6"), ids.join(","));
  check("with the catalogue's display names", scanned.models.find((m) => m.id === "gemini-3.8-flash-high")?.name === "Gemini 3.8 Flash (High)", scanned.models.find((m) => m.id === "gemini-3.8-flash-high")?.name);

  /**
   * Two treatments, because these are two different situations. An id the editor
   * uses for inline completion is noise in a model picker and is dropped. An
   * image, transcription, superseded or no-capacity model is a real model the
   * account really has, so it is listed and left disabled — routing and the combo
   * builder skip it, a rescan will not re-enable it, and it can be turned on by
   * someone who knows better.
   */
  check("editor-internal ids are dropped", !ids.some((id) => /^(chat|tab)_/.test(id)), ids.filter((id) => /^(chat|tab)_/.test(id)).join(","));
  check("as is the transcription model", !ids.includes("proactive-observer-v10") && !ids.includes("models/proactive-observer-v10"), ids.join(","));
  const off = (id: string) => scanned.models.find((m) => m.id === id)?.enabled === false;
  check("an image model is listed but off", ids.includes("gemini-3.1-flash-image") && off("gemini-3.1-flash-image"));
  check("a superseded model is listed but off", ids.includes("gemini-3.1-pro-high") && off("gemini-3.1-pro-high"));
  /**
   * Nothing in the catalogue marks this one: it is advertised, recommended, and
   * answers 503 for every request. Only a hard-coded exclusion catches it, and
   * without it the very first id a fresh scan tests is a guaranteed failure.
   */
  check("and so is the pro model with no capacity", ids.includes("gemini-2.5-pro") && off("gemini-2.5-pro"));
  check("the default agent model leads the list", ids[0] === "gemini-3.8-flash-high", ids.slice(0, 4).join(","));
  check("recommended models come before the rest", ids.indexOf("gemini-3.8-flash-low") < ids.indexOf("gemini-2.5-flash"), ids.join(","));
  check("and disabled ones sink to the bottom", scanned.models.filter((m) => m.enabled === false).every((m) => ids.indexOf(m.id) >= ids.length - 3), ids.join(","));

  /**
   * A scan that fails must not wipe the list. The UI offers "Scan from provider"
   * on a connection that is already working, and an empty catalogue there would
   * leave it with no model to route to.
   */
  catalogueStatus = 503;
  const failedScan = await discoverModels(conn);
  check("a failed scan falls back to the curated list", failedScan.source === "registry" && failedScan.models.length > 0, `${failedScan.source} ${failedScan.models.length}`);
  check("and says what went wrong", /503/.test(failedScan.error ?? ""), failedScan.error);
  catalogueStatus = 200;

  const emptyBefore = catalogueReply;
  catalogueReply = { models: {}, tabModelIds: [] };
  const emptyScan = await discoverModels(conn);
  check("an empty catalogue falls back too", emptyScan.source === "registry" && emptyScan.models.length > 0, `${emptyScan.source} ${emptyScan.models.length}`);
  catalogueReply = emptyBefore;

  /**
   * Every id the curated list ships has to be one this endpoint answers, because
   * it is what a brand-new connection tests against before any scan. The two
   * that 503/400 are asserted absent by name — they are both in the catalogue and
   * both look like reasonable choices.
   */
  const curated = (await import("../src/providers/index.js")).getRegistryEntry("geminicli")!.models.map((m) => m.id);
  check("the curated list excludes the models that always fail", !curated.includes("gemini-2.5-pro") && !curated.includes("gemini-3.1-pro-high"), curated.join(","));
  check("and leads with one that works", curated[0] === "gemini-3.8-flash-high", curated[0]);

  /**
   * A model with no capacity is not a broken connection, and the hint has to say
   * so. Code Assist answers `503 No capacity available for model gemini-2.5-pro`
   * indefinitely for one id while every other id on the same account replies in
   * under a second — a generic "provider unavailable" sends the user looking at
   * their credentials instead of at the model picker.
   */
  generateStatus = 503;
  generateError = { message: "No capacity available for model gemini-2.5-pro on the server", status: "UNAVAILABLE" };
  const noCapacity = await testConnection(conn, "gemini-2.5-pro");
  check("a model with no capacity fails as such", noCapacity.success === false && noCapacity.status === 503, `${noCapacity.status}`);
  check("and the hint points at the model, not the account", /try another model/i.test(noCapacity.hint ?? "") && !/quota|credential/i.test(noCapacity.hint ?? ""), noCapacity.hint);
  generateStatus = 200;
  generateError = { message: "quota exceeded for this project", status: "RESOURCE_EXHAUSTED" };

  /**
   * An override endpoint is scanned at its own host, with the RPC method kept.
   *
   * The generic rewrite turns `…/v1/chat/completions` into `…/v1/models`, which
   * for this provider would ask `…/v1internal/models` — a 404, and a scan that
   * quietly returned the curated list while looking like it had worked.
   */
  seen.length = 0;
  repos.updateConnection(conn.id, { baseUrl: "https://gcli-mirror.test/v1internal" });
  const viaMirror = await discoverModels(repos.getConnectionById(conn.id)!);
  check("an override is scanned at its own host", seen.some((s) => s.host === "mirror"), seen.map((s) => `${s.host}${s.path}`).join(" "));
  check("keeping the rpc method rather than appending /models", seen.find((s) => s.host === "mirror")?.path === "/v1internal:fetchAvailableModels", seen.find((s) => s.host === "mirror")?.path);
  check("and returns what the override answered", viaMirror.models.map((m) => m.id).join(",") === "mirror-model", viaMirror.models.map((m) => m.id).join(","));
  repos.updateConnection(conn.id, { baseUrl: "" });

  // A discovery failure is an account problem and must read like one.
  clearGeminiCliProjectCache();
  loadReply = { currentTier: { id: "standard-tier" }, ineligibleTiers: [{ reasonMessage: "no entitlement" }] };
  const denied = await testConnection(conn, "gemini-2.5-flash");
  check("a denied discovery fails the test with the reason", denied.success === false && /no entitlement/.test(denied.error ?? ""), denied.error);
  loadReply = { currentTier: { id: "free-tier" }, cloudaicompanionProject: "managed-project-1" };

  /**
   * A stale sign-in fails the pre-flight, which never reaches the provider and
   * so arrives with status 0 — where the generic hint blames the network and
   * sends the user looking in entirely the wrong place.
   */
  clearGeminiCliProjectCache();
  loadStatus = 401;
  const stale = await testConnection(conn, "gemini-2.5-flash");
  check("an expired sign-in fails with the http status named", stale.success === false && /HTTP 401/.test(stale.error ?? ""), stale.error);
  check("and is not blamed on the network", /sign in again/i.test(stale.hint ?? "") && !/network/i.test(stale.hint ?? ""), stale.hint);
  loadStatus = 200;
} finally {
  repos.deleteConnection(conn.id);
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);
(await import("../src/store/db.js")).closeDb();
process.exitCode = fail > 0 ? 1 : 0;
