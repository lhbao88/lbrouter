/**
 * Regressions for GitHub Copilot, whose auth does not work like anything else in
 * the registry.
 *
 * The device flow hands over a GitHub token, and `api.githubcopilot.com` rejects
 * it: it wants a short-lived Copilot token minted from it at
 * `api.github.com/copilot_internal/v2/token`. Before this executor existed the
 * GitHub token went straight to the chat endpoint, so a signed-in, enabled
 * Copilot connection answered 401 to every request — including the connection
 * test, which made it look like a bad login.
 *
 * The network is faked with undici's MockAgent rather than a local server: the
 * exchange host is fixed, and the point is to assert what reaches api.github.com
 * and api.githubcopilot.com specifically.
 */
import { MockAgent, setGlobalDispatcher } from "undici";
import { getExecutor, CopilotExecutor } from "../src/executors/index.js";
import { clearCopilotTokenCache } from "../src/executors/copilot.js";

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

const github = agent.get("https://api.github.com");
const copilot = agent.get("https://api.githubcopilot.com");

/** Every exchange request seen, and what the mint replies with next. */
const exchanges: any[] = [];
let mintStatus = 200;
let mintBody: any = null;
const futureExp = Math.floor(Date.now() / 1000) + 1800;

function mintReply(exp: number, extra: Record<string, unknown> = {}) {
  return { token: `tid=abc123;exp=${exp};sku=copilot`, expires_at: exp, refresh_in: 1500, ...extra };
}
mintBody = mintReply(futureExp);

github
  .intercept({ path: "/copilot_internal/v2/token", method: "GET" })
  .reply((opts: any) => {
    exchanges.push(opts);
    return { statusCode: mintStatus, data: mintStatus === 200 ? mintBody : { message: "no access" } };
  })
  .persist();

const chats: any[] = [];
copilot
  .intercept({ path: "/chat/completions", method: "POST" })
  .reply((opts: any) => {
    chats.push(opts);
    return {
      statusCode: 200,
      data: {
        id: "chatcmpl-cop",
        object: "chat.completion",
        model: "gpt-4o",
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      },
    };
  })
  .persist();

const modelScans: any[] = [];
const messagesCalls: any[] = [];
copilot
  .intercept({ path: "/v1/messages", method: "POST" })
  .reply((opts: any) => {
    messagesCalls.push(opts);
    return {
      statusCode: 200,
      data: {
        id: "msg_cop",
        type: "message",
        role: "assistant",
        model: "claude-opus-5.5",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 4, output_tokens: 1 },
      },
    };
  })
  .persist();

const responsesCalls: any[] = [];
copilot
  .intercept({ path: "/responses", method: "POST" })
  .reply((opts: any) => {
    responsesCalls.push(opts);
    return {
      statusCode: 200,
      data: {
        id: "resp_cop",
        object: "response",
        model: "gpt-5.6-luna",
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] },
        ],
        usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
      },
    };
  })
  .persist();

copilot
  .intercept({ path: "/models", method: "GET" })
  .reply((opts: any) => {
    modelScans.push(opts);
    return {
      statusCode: 200,
      data: {
        data: [
          { id: "gpt-4o", name: "GPT-4o", capabilities: { type: "chat" } },
          { id: "text-embedding-3-small", name: "Embedding", capabilities: { type: "embeddings" } },
          { id: "claude-3.7-sonnet", name: "Claude 3.7 Sonnet", capabilities: { type: "chat" } },
        ],
      },
    };
  })
  .persist();

const executor = getExecutor("copilot");
const credentials = { accessToken: "gho_verify_token" };

// ────────────────────────────────────────────────────────────────────────────────
// 0. Per-model endpoint routing
// ────────────────────────────────────────────────────────────────────────────────
// Copilot no longer serves one surface: Claude models live on /v1/messages, the
// GPT-5.x/6.x line + Grok + MAI on /responses, and Gemini/Kimi/older models on
// /chat/completions. The wrong surface is a 400, so the executor has to pick per
// model and the strategy layer must translate for that same surface.

check("a Claude model routes to Anthropic Messages", executor.formatFor("claude-opus-5.5") === "claude", executor.formatFor("claude-opus-5.5"));
check("a GPT-5.x model routes to Responses", executor.formatFor("gpt-5.6-luna") === "openai-responses", executor.formatFor("gpt-5.6-luna"));
check("a GPT-6.x model routes to Responses", executor.formatFor("gpt-6.2-sol") === "openai-responses", executor.formatFor("gpt-6.2-sol"));
check("a Grok model routes to Responses", executor.formatFor("grok-4.7") === "openai-responses", executor.formatFor("grok-4.7"));
check("an MAI model routes to Responses", executor.formatFor("mai-code-2") === "openai-responses", executor.formatFor("mai-code-2"));
check("a Gemini model stays on Chat Completions", executor.formatFor("gemini-4-neon") === "openai", executor.formatFor("gemini-4-neon"));
check("Kimi stays on Chat Completions", executor.formatFor("kimi-k3") === "openai", executor.formatFor("kimi-k3"));
// An unknown id keeps the historical behaviour rather than guessing wildly.
check("an unrecognised model defaults to Chat Completions", executor.formatFor("some-future-model") === "openai", executor.formatFor("some-future-model"));

// Each model's request must reach the path its surface lives on.
check("a Claude model is addressed at /v1/messages", executor.buildUrl("claude-opus-5.5", false) === "https://api.githubcopilot.com/v1/messages", executor.buildUrl("claude-opus-5.5", false));
check("a GPT-5.x model is addressed at /responses", executor.buildUrl("gpt-5.6-luna", false) === "https://api.githubcopilot.com/responses", executor.buildUrl("gpt-5.6-luna", false));
check("a Gemini model is addressed at /chat/completions", executor.buildUrl("gemini-4-neon", false) === "https://api.githubcopilot.com/chat/completions", executor.buildUrl("gemini-4-neon", false));
// An operator who pointed straight at one surface keeps their URL.
check("an explicit surface URL is left untouched", executor.buildUrl("claude-opus-5.5", false, "https://proxy.example.com/v1/messages") === "https://proxy.example.com/v1/messages", executor.buildUrl("claude-opus-5.5", false, "https://proxy.example.com/v1/messages"));

// ────────────────────────────────────────────────────────────────────────────────
// 1. Wiring
// ────────────────────────────────────────────────────────────────────────────────

check("copilot resolves to the specialised executor", executor instanceof CopilotExecutor, executor.constructor.name);
check("copilot speaks plain chat completions", executor.getFormat() === "openai");
check("copilot does not force streaming", executor.forcesStream() === false);

// ────────────────────────────────────────────────────────────────────────────────
// 2. The token exchange
// ────────────────────────────────────────────────────────────────────────────────

clearCopilotTokenCache();
exchanges.length = 0;

const prepared = await executor.prepareCredentials(credentials, null);
check("the exchange was called", exchanges.length === 1, `${exchanges.length} call(s)`);
check("the exchange used the GitHub token", header(exchanges[0]?.headers, "authorization") === "token gho_verify_token", String(header(exchanges[0]?.headers, "authorization")));
// VS Code sends `token …` here, not `Bearer …`; the endpoint is picky about it.
check("the exchange did not send Bearer", !String(header(exchanges[0]?.headers, "authorization")).startsWith("Bearer"));
check("the exchange identified the editor", header(exchanges[0]?.headers, "editor-version") === "vscode/1.95.0", String(header(exchanges[0]?.headers, "editor-version")));
check("the minted token replaces the GitHub one", prepared.accessToken === `tid=abc123;exp=${futureExp};sku=copilot`, String(prepared.accessToken));
check("the GitHub token is not left in apiKey", prepared.apiKey === undefined);
check("the stored credentials are not mutated", credentials.accessToken === "gho_verify_token");

// A pasted GitHub token in the API key field is the same thing to the exchange.
clearCopilotTokenCache();
exchanges.length = 0;
const fromApiKey = await executor.prepareCredentials({ apiKey: "gho_pasted" }, null);
check("an apiKey credential is exchanged too", header(exchanges[0]?.headers, "authorization") === "token gho_pasted", String(header(exchanges[0]?.headers, "authorization")));
check("the exchanged token is used as the bearer", fromApiKey.accessToken?.startsWith("tid=") === true);

// Nothing to exchange must not become a request with no auth at all.
exchanges.length = 0;
const empty = await executor.prepareCredentials({}, null);
check("no credential means no exchange", exchanges.length === 0 && empty.accessToken === undefined);

// ────────────────────────────────────────────────────────────────────────────────
// 3. Caching
// ────────────────────────────────────────────────────────────────────────────────
// The token lasts about half an hour. Minting one per request would triple the
// latency of every call and hammer an endpoint that is not public API.

clearCopilotTokenCache();
exchanges.length = 0;
await executor.prepareCredentials(credentials, null);
await executor.prepareCredentials(credentials, null);
await executor.prepareCredentials(credentials, null);
check("a live token is reused", exchanges.length === 1, `${exchanges.length} exchange(s) for 3 requests`);

// Two different accounts must not share one token.
exchanges.length = 0;
await executor.prepareCredentials({ accessToken: "gho_other_account" }, null);
check("a different token mints its own", exchanges.length === 1, `${exchanges.length}`);

// Concurrent requests on a cold cache are the interesting case: without a shared
// in-flight promise, ten parallel requests mint ten tokens.
clearCopilotTokenCache();
exchanges.length = 0;
const parallel = await Promise.all(
  Array.from({ length: 5 }, () => executor.prepareCredentials(credentials, null))
);
check("concurrent requests share one exchange", exchanges.length === 1, `${exchanges.length} exchange(s) for 5 parallel requests`);
check("every concurrent request got the token", parallel.every((c) => c.accessToken?.startsWith("tid=")));

/**
 * An expired token must be re-minted. The authority is the `exp=` inside the
 * token, not the `expires_at` beside it — trusting the field alone would leave a
 * dead token in the cache for an hour, which is a 401 per request until restart.
 */
clearCopilotTokenCache();
exchanges.length = 0;
const pastExp = Math.floor(Date.now() / 1000) - 10;
mintBody = { token: `tid=stale;exp=${pastExp};`, expires_at: Math.floor(Date.now() / 1000) + 86_400 };
await executor.prepareCredentials(credentials, null);
await executor.prepareCredentials(credentials, null);
check("an expired token is re-minted", exchanges.length === 2, `${exchanges.length} exchange(s)`);

// A token within the safety margin counts as expired: mid-flight expiry is a
// 401 the client sees, and re-minting early costs nothing.
clearCopilotTokenCache();
exchanges.length = 0;
mintBody = mintReply(Math.floor(Date.now() / 1000) + 30);
await executor.prepareCredentials(credentials, null);
await executor.prepareCredentials(credentials, null);
check("a token expiring within the margin is re-minted", exchanges.length === 2, `${exchanges.length} exchange(s)`);

// No expiry information anywhere still has to produce a usable token.
clearCopilotTokenCache();
exchanges.length = 0;
mintBody = { token: "tid=noexp;sku=copilot" };
const noExpiry = await executor.prepareCredentials(credentials, null);
check("a token with no expiry is still used", noExpiry.accessToken === "tid=noexp;sku=copilot", String(noExpiry.accessToken));
await executor.prepareCredentials(credentials, null);
check("a token with no expiry is cached for the hour", exchanges.length === 1, `${exchanges.length}`);

mintBody = mintReply(futureExp);

// ────────────────────────────────────────────────────────────────────────────────
// 4. Failures
// ────────────────────────────────────────────────────────────────────────────────
// These used to surface as a bare 401 from the chat endpoint, which points the
// user at the wrong thing entirely.

clearCopilotTokenCache();
mintStatus = 403;
let failure: any = null;
try {
  await executor.prepareCredentials(credentials, null);
} catch (error: any) {
  failure = error;
}
check("a rejected exchange throws", failure !== null);
check("the error names the exchange", /token exchange failed/i.test(failure?.message ?? ""), failure?.message);
check("the error explains a 403", /subscription/i.test(failure?.message ?? ""), failure?.message);

clearCopilotTokenCache();
mintStatus = 401;
failure = null;
try {
  await executor.prepareCredentials(credentials, null);
} catch (error: any) {
  failure = error;
}
check("the error explains a 401", /sign in again/i.test(failure?.message ?? ""), failure?.message);

// A failed exchange must not be cached as success.
mintStatus = 200;
clearCopilotTokenCache();
exchanges.length = 0;
mintBody = { expires_at: futureExp };
failure = null;
try {
  await executor.prepareCredentials(credentials, null);
} catch (error: any) {
  failure = error;
}
check("a reply with no token throws", /no token/i.test(failure?.message ?? ""), failure?.message);
mintBody = mintReply(futureExp);
const recovered = await executor.prepareCredentials(credentials, null);
check("the next attempt after a failure succeeds", recovered.accessToken?.startsWith("tid=") === true, String(recovered.accessToken));

// ────────────────────────────────────────────────────────────────────────────────
// 5. What reaches the chat endpoint
// ────────────────────────────────────────────────────────────────────────────────

clearCopilotTokenCache();
chats.length = 0;

const chatResponse = await executor.execute(
  "gpt-4o",
  { messages: [{ role: "user", content: "hi" }], max_tokens: 8, stream: false },
  credentials,
  null
);
check("the chat request succeeded", chatResponse.status === 200, `HTTP ${chatResponse.status}`);
await chatResponse.text();

const sent = chats[0];
check("the chat request used the minted token", header(sent?.headers, "authorization") === `Bearer tid=abc123;exp=${futureExp};sku=copilot`, String(header(sent?.headers, "authorization")));
// The whole bug in one assertion.
check("the GitHub token never reaches Copilot", !JSON.stringify(sent?.headers ?? {}).includes("gho_verify_token"));
check("the integration id is sent", header(sent?.headers, "copilot-integration-id") === "vscode-chat");
check("the editor version is sent", header(sent?.headers, "editor-version") === "vscode/1.95.0");
check("a request id is sent", /^[0-9a-f-]{36}$/.test(header(sent?.headers, "x-request-id") ?? ""), String(header(sent?.headers, "x-request-id")));
check("a user turn is attributed to the user", header(sent?.headers, "x-initiator") === "user", String(header(sent?.headers, "x-initiator")));
check("no vision header on a text request", header(sent?.headers, "copilot-vision-request") === undefined);
check("the model is in the body", JSON.parse(sent?.body ?? "{}").model === "gpt-4o");

// Two requests must not share a request id.
await (await executor.execute("gpt-4o", { messages: [{ role: "user", content: "again" }] }, credentials, null)).text();
check(
  "each request gets its own id",
  header(chats[0]?.headers, "x-request-id") !== header(chats[1]?.headers, "x-request-id"),
  `${header(chats[0]?.headers, "x-request-id")} vs ${header(chats[1]?.headers, "x-request-id")}`
);

/**
 * An image only reaches the model when the request declares itself a vision
 * request; otherwise the attachment is dropped or the call rejected outright.
 */
chats.length = 0;
await (
  await executor.execute(
    "gpt-4o",
    {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image_url", image_url: { url: "data:image/png;base64,iVBOR" } },
          ],
        },
      ],
    },
    credentials,
    null
  )
).text();
check("an image request declares vision", header(chats[0]?.headers, "copilot-vision-request") === "true", String(header(chats[0]?.headers, "copilot-vision-request")));

// A conversation the caller is driving programmatically is an agent turn, which
// Copilot accounts for differently from something a human just typed.
chats.length = 0;
await (
  await executor.execute(
    "gpt-4o",
    {
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "w", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "31C" },
      ],
    },
    credentials,
    null
  )
).text();
check("a tool turn is attributed to the agent", header(chats[0]?.headers, "x-initiator") === "agent", String(header(chats[0]?.headers, "x-initiator")));

// ────────────────────────────────────────────────────────────────────────────────
// 5b. Each surface gets a body in its own shape
// ────────────────────────────────────────────────────────────────────────────────
// The point of per-model routing is not just the URL: a Claude model sent an
// OpenAI-shaped body (or the reverse) is a 400 even at the right path. The
// strategy layer translates for `formatFor(model)`, so drive that same pair here
// and assert the wire body matches the surface.

const { translateRequest } = await import("../src/translate/index.js");

clearCopilotTokenCache();
messagesCalls.length = 0;
const claudeBody = translateRequest(
  { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }], max_tokens: 16, stream: false },
  "openai",
  executor.formatFor("claude-opus-5.5")
);
const claudeResp = await executor.execute("claude-opus-5.5", claudeBody, credentials, null);
check("a Claude-model request succeeds", claudeResp.status === 200, `HTTP ${claudeResp.status}`);
await claudeResp.text();
const claudeSent = messagesCalls[0];
check("a Claude model reached /v1/messages", claudeSent !== undefined);
const claudeWire = JSON.parse(claudeSent?.body ?? "{}");
check("the Claude surface was sent an Anthropic body", Array.isArray(claudeWire.messages) && claudeWire.max_tokens !== undefined && claudeWire.stream === false, JSON.stringify(Object.keys(claudeWire)));
check("the Claude surface body names the model", claudeWire.model === "claude-opus-5.5", String(claudeWire.model));

clearCopilotTokenCache();
responsesCalls.length = 0;
const responsesBody = translateRequest(
  { model: "gpt-5.6-luna", messages: [{ role: "user", content: "hi" }], max_tokens: 16, stream: false },
  "openai",
  executor.formatFor("gpt-5.6-luna")
);
const responsesResp = await executor.execute("gpt-5.6-luna", responsesBody, credentials, null);
check("a GPT-5.x request succeeds", responsesResp.status === 200, `HTTP ${responsesResp.status}`);
await responsesResp.text();
const responsesSent = responsesCalls[0];
check("a GPT-5.x model reached /responses", responsesSent !== undefined);
const responsesWire = JSON.parse(responsesSent?.body ?? "{}");
check("the Responses surface was sent a Responses body", responsesWire.input !== undefined && responsesWire.messages === undefined, JSON.stringify(Object.keys(responsesWire)));
check("the Responses surface body names the model", responsesWire.model === "gpt-5.6-luna", String(responsesWire.model));

// ────────────────────────────────────────────────────────────────────────────────
// 6. Discovery and the connection test
// ────────────────────────────────────────────────────────────────────────────────
// Both go through the same auth, so both were 401 before. The model list is what
// the combo builder offers, so a broken scan means an empty picker.

const repos = await import("../src/store/repos.js");
const { discoverModels, testConnection } = await import("../src/services/connectionTest.js");

for (const c of repos.getAllConnections()) {
  if (c.label.startsWith("verify-copilot")) repos.deleteConnection(c.id);
}

const conn = repos.createConnection({
  provider: "copilot",
  label: "verify-copilot",
  authType: "oauth",
  credentials: { accessToken: "gho_verify_token" },
  models: [],
});

try {
  clearCopilotTokenCache();
  modelScans.length = 0;
  const discovered = await discoverModels(conn);
  check("the model scan reached the provider", discovered.source === "provider", `${discovered.source} ${discovered.error ?? ""}`);
  check("the scan used the minted token", header(modelScans[0]?.headers, "authorization")?.startsWith("Bearer tid=") === true, String(header(modelScans[0]?.headers, "authorization")));
  check("the scan found the chat models", discovered.models.some((m) => m.id === "gpt-4o") && discovered.models.some((m) => m.id === "claude-3.7-sonnet"), discovered.models.map((m) => m.id).join(","));

  chats.length = 0;
  const test = await testConnection(conn, "gpt-4o");
  check("the connection test passes", test.success === true, test.error ?? `HTTP ${test.status}`);
  check("the test went to Copilot with the minted token", header(chats[0]?.headers, "authorization")?.startsWith("Bearer tid=") === true, String(header(chats[0]?.headers, "authorization")));

  // A scan that cannot mint a token must say so, not silently show the registry
  // list as though the account were fine.
  clearCopilotTokenCache();
  mintStatus = 403;
  const denied = await discoverModels(conn);
  check("a denied scan falls back to the registry list", denied.source === "registry" && denied.models.length > 0, `${denied.source} ${denied.models.length}`);
  check("a denied scan explains why", /token exchange failed/i.test(denied.error ?? ""), denied.error);

  const deniedTest = await testConnection(conn, "gpt-4o");
  check("a denied test fails with the real reason", deniedTest.success === false && /token exchange failed/i.test(deniedTest.error ?? ""), deniedTest.error);
  // The generic status-0 hint would blame the network for what is an account problem.
  check("a denied test points at the subscription", /subscription/i.test(deniedTest.hint ?? ""), deniedTest.hint);
  mintStatus = 200;
} finally {
  repos.deleteConnection(conn.id);
}

console.log("");
console.log(`${pass} passing, ${fail} failing`);
process.exitCode = fail > 0 ? 1 : 0;
