/**
 * Regressions for Gemini CLI, which reaches Gemini through the Code Assist API
 * rather than the public one.
 *
 * Three things differ from every other Gemini path and each fails in a way that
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
 *
 * The network is faked with undici's MockAgent: the host is fixed and the point
 * is to assert exactly what reaches cloudcode-pa.googleapis.com.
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
const cloudcode = agent.get("https://cloudcode-pa.googleapis.com");

/** Every request seen, by method name, with its parsed body. */
const seen: Array<{ path: string; method: string; body: any; headers: any }> = [];
function record(opts: any) {
  let body: any = null;
  try {
    body = opts.body ? JSON.parse(String(opts.body)) : null;
  } catch {
    body = String(opts.body);
  }
  seen.push({ path: opts.path, method: opts.method, body, headers: opts.headers });
}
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
cloudcode
  .intercept({ path: "/v1internal:generateContent", method: "POST" })
  .reply((opts: any) => {
    record(opts);
    if (generateStatus !== 200) {
      return {
        statusCode: generateStatus,
        data: { error: { code: generateStatus, message: "quota exceeded for this project", status: "RESOURCE_EXHAUSTED" } },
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

cloudcode
  .intercept({ path: "/v1internal:streamGenerateContent?alt=sse", method: "POST" })
  .reply((opts: any) => {
    record(opts);
    const frame = (o: unknown) => `data: ${JSON.stringify(o)}\r\n\r\n`;
    const body =
      frame({ response: { candidates: [{ content: { parts: [{ text: "Hel" }] } }] }, traceId: "t" }) +
      frame({ response: { candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } }, traceId: "t" });
    return {
      statusCode: 200,
      data: body,
      responseOptions: { headers: { "content-type": "text/event-stream", "content-length": String(body.length) } },
    };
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

// ────────────────────────────────────────────────────────────────────────────────
// 2. URL shape — method on the base, model nowhere in the path
// ────────────────────────────────────────────────────────────────────────────────

const plainUrl = executor.buildUrl("gemini-2.5-flash", false);
const streamUrl = executor.buildUrl("gemini-2.5-flash", true);
check("a plain request targets :generateContent", plainUrl === "https://cloudcode-pa.googleapis.com/v1internal:generateContent", plainUrl);
check("a stream targets :streamGenerateContent with SSE framing", streamUrl === "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse", streamUrl);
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
const noProject = executor.transformRequest("m", { contents: [] }, false, { accessToken: "t" });
check("no project means no project field, not an empty one", !("project" in noProject), Object.keys(noProject).join(","));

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

// A failure body must arrive as Google sent it, so parseError finds the message.
generateStatus = 429;
const failed = await executor.execute("gemini-2.5-flash", { contents: [], stream: false }, credentials, null);
check("a failure keeps its status", failed.status === 429, String(failed.status));
const parsed = await executor.parseError(failed);
check("and its original error message", /quota exceeded/.test(parsed), parsed);
generateStatus = 200;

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
  const result = await testConnection(conn);
  check("the connection test passes end to end", result.success === true, result.error ?? `${result.status} ${result.model}`);
  check("using a curated model", result.model === "gemini-2.5-pro", String(result.model));

  // No discovery endpoint exists for Code Assist; the scan must fall back to
  // the curated list rather than fail the UI.
  const scanned = await discoverModels(conn);
  check("a model scan falls back to the registry list", scanned.source === "registry" && scanned.models.length > 0, `${scanned.source} ${scanned.models.length}`);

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
