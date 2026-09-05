/**
 * Regressions for the admin API — the control plane the dashboard drives.
 *
 * Runs against a throwaway database (DATA_DIR is redirected before any src
 * import) so the assertions about usage rows and /stats counts are deterministic
 * and the developer's real data is never touched.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMP_DATA_DIR = mkdtempSync(join(tmpdir(), "brouter-admin-"));
process.env.DATA_DIR = TEMP_DATA_DIR;

// Every src import has to come after that assignment: config.ts reads DATA_DIR at
// module load, and db.ts opens the file on first use.
const { config } = await import("../src/config.js");
const { app } = await import("../src/index.js");
const repos = await import("../src/store/repos.js");
const settings = await import("../src/settings.js");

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

const AUTH = { Authorization: `Bearer ${config.ADMIN_PASSWORD}`, "Content-Type": "application/json" };

function req(path: string, init: RequestInit = {}) {
  return app.request(path, {
    ...init,
    headers: { ...AUTH, ...(init.headers as Record<string, string> | undefined) },
  });
}

// ────────────────────────────────────────────────────────────────────────────────
// 1. Auth
// ────────────────────────────────────────────────────────────────────────────────

check("no Authorization header is rejected", (await app.request("/api/stats")).status === 401);
check(
  "a wrong token is rejected",
  (await app.request("/api/stats", { headers: { Authorization: "Bearer nope" } })).status === 401
);

/**
 * A wrong token of a different length is the case a naive timingSafeEqual breaks
 * on: the raw buffers differ in size, so it throws, and the throw surfaces as a
 * 500 that tells an attacker their guess was the wrong *length*.
 */
const longGuess = await app.request("/api/stats", {
  headers: { Authorization: `Bearer ${"x".repeat(500)}` },
});
check("a wrong token of another length is a clean 401", longGuess.status === 401, `got ${longGuess.status}`);
check(
  "an empty bearer value is rejected",
  (await app.request("/api/stats", { headers: { Authorization: "Bearer " } })).status === 401
);
check("the correct token is accepted", (await req("/api/stats")).status === 200);

// ────────────────────────────────────────────────────────────────────────────────
// 2. /meta reports a reachable origin
// ────────────────────────────────────────────────────────────────────────────────
// The dashboard prints baseUrl as the endpoint to paste into a client, so a bind
// address that no client can dial is worse than useless.

const realHost = config.HOST;
const realPublic = config.PUBLIC_URL;

(config as any).HOST = "0.0.0.0";
(config as any).PUBLIC_URL = "";
let meta = await (await req("/api/meta")).json();
check("a wildcard bind is not advertised as the endpoint", !meta.baseUrl.includes("0.0.0.0"), meta.baseUrl);
check("the wildcard falls back to loopback", meta.baseUrl === "http://127.0.0.1:20180/v1", meta.baseUrl);

(config as any).HOST = "::";
meta = await (await req("/api/meta")).json();
check("an IPv6 wildcard also yields loopback", !meta.baseUrl.includes("::"), meta.baseUrl);

(config as any).PUBLIC_URL = "https://router.example.com/";
meta = await (await req("/api/meta")).json();
check(
  "PUBLIC_URL wins over the bind address",
  meta.baseUrl === "https://router.example.com/v1",
  meta.baseUrl
);
check(
  "chat and models URLs share that origin",
  meta.chatCompletionsUrl === "https://router.example.com/v1/chat/completions" &&
    meta.modelsUrl === "https://router.example.com/v1/models",
  `${meta.chatCompletionsUrl} | ${meta.modelsUrl}`
);

(config as any).HOST = realHost;
(config as any).PUBLIC_URL = realPublic;

meta = await (await req("/api/meta")).json();
check("meta lists the routing strategies", meta.strategies?.includes("fusion"), String(meta.strategies));
check(
  "meta ships a settings schema for the dashboard form",
  Array.isArray(meta.settingsSchema) && meta.settingsSchema.length > 0,
  `${meta.settingsSchema?.length} field(s)`
);
check(
  "every schema field declares a type and a default",
  meta.settingsSchema.every((f: any) => f.key && f.type && f.default !== undefined)
);

// ────────────────────────────────────────────────────────────────────────────────
// 2b. /registry is what the whole "add a connection" flow is built from
// ────────────────────────────────────────────────────────────────────────────────
// Every picker in the dashboard is populated from this one payload, so a field
// missing here is a form the user cannot fill in correctly.

const registry = await (await req("/api/registry")).json();
check("the registry lists providers", Array.isArray(registry) && registry.length > 0, `${registry.length}`);
check(
  "each provider carries what a form needs",
  registry.every((p: any) => p.id && p.name && p.category && Array.isArray(p.authTypes) && Array.isArray(p.models)),
  registry.filter((p: any) => !p.id || !p.name || !p.category).map((p: any) => p.id).join(",")
);
check(
  "no provider offers an empty set of auth types",
  registry.every((p: any) => p.authTypes.length > 0),
  registry.filter((p: any) => !p.authTypes.length).map((p: any) => p.id).join(",")
);
check(
  "an oauth provider ships its flow",
  registry.filter((p: any) => p.authTypes.includes("oauth")).every((p: any) => p.oauth?.flow),
  registry.filter((p: any) => p.authTypes.includes("oauth")).map((p: any) => `${p.id}:${p.oauth?.flow}`).join(" ")
);
check(
  "the scan button is only offered where a catalogue exists",
  registry.every((p: any) => typeof p.canScanModels === "boolean") &&
    registry.find((p: any) => p.id === "openai")?.canScanModels === true
);
// Never send a secret to the browser, even one baked into the registry.
check(
  "the registry payload carries no credentials",
  !JSON.stringify(registry).match(/"(apiKey|accessToken|clientSecret)"/),
);
/**
 * By value as well as by field name. Gemini CLI is the first entry to carry a
 * client secret at all, so a future projection that forwarded `oauth` wholesale
 * would ship it to every browser and this is what would catch it.
 */
check(
  "and no installed-app client secret by value",
  !/GOCSPX-/.test(JSON.stringify(registry))
);

/**
 * A provider whose access rules a router cannot satisfy has to say so before the
 * user signs in. `claudecode` is the one: the login works, but Anthropic serves
 * those subscription tokens to the Claude Code client itself.
 */
const claudecode = registry.find((p: any) => p.id === "claudecode");
check("the caveat field reaches the dashboard", claudecode?.note !== undefined, String(claudecode?.note).slice(0, 60));
check("claude code warns before sign-in", /api key/i.test(claudecode?.note ?? ""), claudecode?.note);
check(
  "providers that just work carry no caveat",
  registry.find((p: any) => p.id === "openai")?.note === null &&
    registry.find((p: any) => p.id === "copilot")?.note === null
);

// ── the account logins beyond an API key ────────────────────────────────────
{
  const gcli = registry.find((p: any) => p.id === "geminicli");
  check("gemini cli is offered as a login", gcli?.category === "oauth" && gcli?.oauth?.flow === "pkce", `${gcli?.category} ${gcli?.oauth?.flow}`);
  // Pasting a raw Google access token would work for an hour and then die with
  // no way to refresh it, so the key field is deliberately not offered.
  check("and only as a login", JSON.stringify(gcli?.authTypes) === '["oauth"]', JSON.stringify(gcli?.authTypes));
  check("with the loopback caveat spelled out", /127\.0\.0\.1|localhost/.test(gcli?.note ?? ""), gcli?.note);
  check("and no model scan it cannot perform", gcli?.canScanModels === false);

  /**
   * These two are API-key only, and the note is where that is justified: xAI
   * publishes no client for Grok CLI's sign-in, and Qwen withdrew its device
   * flow. Without it "why is there no login button" has no answer in the UI.
   */
  for (const id of ["xai", "qwen"]) {
    const entry = registry.find((p: any) => p.id === id);
    check(`${id} is offered with an api key`, JSON.stringify(entry?.authTypes) === '["apikey"]', JSON.stringify(entry?.authTypes));
    check(`${id} says where to get one`, /^https:\/\//.test(entry?.apiKeyUrl ?? ""), entry?.apiKeyUrl);
    check(`${id} explains why there is no login`, /sign-in|retired|does not publish/i.test(entry?.note ?? ""), entry?.note);
    check(`${id} can scan its own catalogue`, entry?.canScanModels === true);
  }
}

// ────────────────────────────────────────────────────────────────────────────────
// 3. Settings are validated, not written through blind
// ────────────────────────────────────────────────────────────────────────────────

const unknownKey = await req("/api/settings", {
  method: "PATCH",
  body: JSON.stringify({ thisIsNotASetting: 5 }),
});
check("an unknown setting key is rejected", unknownKey.status === 400, `got ${unknownKey.status}`);
check(
  "the rejection names the setting",
  (await unknownKey.json()).error?.includes("thisIsNotASetting")
);

const tooSmall = await req("/api/settings", {
  method: "PATCH",
  body: JSON.stringify({ requestTimeoutMs: 1 }),
});
check("a below-range value is rejected", tooSmall.status === 400, (await tooSmall.json()).error);

const tooBig = await req("/api/settings", {
  method: "PATCH",
  body: JSON.stringify({ usageRetentionDays: 100000 }),
});
check("an above-range value is rejected", tooBig.status === 400);

const notANumber = await req("/api/settings", {
  method: "PATCH",
  body: JSON.stringify({ maxFailurePenalty: "abc" }),
});
check("a non-numeric value is rejected", notANumber.status === 400);

// An empty string is the dangerous one: Number("") is 0, which would quietly set
// a timeout to zero and abort every upstream request instantly.
const emptyString = await req("/api/settings", {
  method: "PATCH",
  body: JSON.stringify({ requestTimeoutMs: "" }),
});
check("an empty string is rejected, not coerced to 0", emptyString.status === 400);

const ok = await req("/api/settings", {
  method: "PATCH",
  body: JSON.stringify({ requestTimeoutMs: 60000, maxFailurePenalty: 2 }),
});
const okBody = await ok.json();
check("a valid patch is accepted", ok.status === 200, `got ${ok.status}`);
check("the response echoes the stored value", okBody.requestTimeoutMs === 60000, String(okBody.requestTimeoutMs));
check("other settings keep their defaults", okBody.usageRetentionDays === 30, String(okBody.usageRetentionDays));

// Form fields arrive as strings; a numeric one must still work.
const asString = await req("/api/settings", {
  method: "PATCH",
  body: JSON.stringify({ maxFailurePenalty: "1" }),
});
check("a numeric string is accepted", asString.status === 200 && (await asString.json()).maxFailurePenalty === 1);

// The point of the store is that the router reads it.
check("the router sees the new value", settings.getSettings().maxFailurePenalty === 1);

// A rejected patch must not have written anything alongside the bad key.
await req("/api/settings", {
  method: "PATCH",
  body: JSON.stringify({ requestTimeoutMs: 90000, bogusKey: 1 }),
});
check(
  "a patch is all-or-nothing",
  settings.getSettings().requestTimeoutMs === 60000,
  String(settings.getSettings().requestTimeoutMs)
);

// A hand-edited out-of-range row must not be able to break the router.
repos.setSetting("requestTimeoutMs", 1);
check(
  "a stored out-of-range value is clamped on read",
  settings.getEffectiveSettings().requestTimeoutMs === 5000,
  String(settings.getEffectiveSettings().requestTimeoutMs)
);
repos.setSetting("requestTimeoutMs", 300000);

// ────────────────────────────────────────────────────────────────────────────────
// 4. Malformed bodies are 400, not 500
// ────────────────────────────────────────────────────────────────────────────────
// Hono turns an unguarded `await c.req.json()` throw into a bare 500, which tells
// the caller the server is broken when in fact their request was.

const key = await (await req("/api/keys", { method: "POST", body: JSON.stringify({ label: "admin-test" }) })).json();
const proxy = await (
  await req("/api/proxies", {
    method: "POST",
    body: JSON.stringify({ name: "admin-test", url: "http://127.0.0.1:9/", type: "http" }),
  })
).json();
const conn = repos.createConnection({
  provider: "custom",
  label: "admin-test-conn",
  authType: "apikey",
  credentials: { apiKey: "no-auth" },
  baseUrl: "http://127.0.0.1:1/v1/chat/completions",
  proxyIds: [],
  proxyStrategy: "none",
  enabled: true,
  cooldownUntil: null,
  lastError: null,
  weight: 1,
  priority: 0,
  models: [],
});

const bodyRoutes: Array<[string, string]> = [
  ["PATCH", "/api/settings"],
  ["PATCH", `/api/keys/${key.apiKey.id}`],
  ["PATCH", `/api/proxies/${proxy.id}`],
  ["PATCH", `/api/connections/${conn.id}`],
  ["PUT", `/api/connections/${conn.id}/models`],
  ["POST", "/api/connections"],
  ["POST", "/api/combos"],
  ["POST", "/api/oauth/start"],
];

for (const [method, path] of bodyRoutes) {
  const res = await req(path, { method, body: "{not json" });
  check(`${method} ${path} rejects malformed JSON with 400`, res.status === 400, `got ${res.status}`);
}

for (const [method, path] of bodyRoutes) {
  const res = await req(path, { method, body: "[1,2,3]" });
  check(`${method} ${path} rejects a JSON array with 400`, res.status === 400, `got ${res.status}`);
}

// A key can legitimately be created with no body at all.
const bodylessKey = await req("/api/keys", { method: "POST" });
check("POST /api/keys works with no body", bodylessKey.status === 201, `got ${bodylessKey.status}`);
const bodylessId = (await bodylessKey.json()).apiKey.id;

// ────────────────────────────────────────────────────────────────────────────────
// 5. /usage clamps both ends of its limit
// ────────────────────────────────────────────────────────────────────────────────
// SQLite reads a negative LIMIT as *unlimited*, so clamping only the upper bound
// let ?limit=-1 dump the entire log in one response.

for (let i = 0; i < 105; i++) {
  repos.logUsage({
    ts: new Date(Date.now() - i * 1000).toISOString(),
    combo: null,
    model: "admin-test-model",
    provider: "custom",
    connectionId: conn.id,
    proxyId: null,
    status: 200,
    latencyMs: 10,
    promptTokens: 1,
    completionTokens: 1,
  });
}

const negative = await (await req("/api/usage?limit=-1")).json();
check("?limit=-1 does not dump the whole log", negative.length === 100, `${negative.length} rows`);

const zero = await (await req("/api/usage?limit=0")).json();
check("?limit=0 falls back to the default", zero.length === 100, `${zero.length} rows`);

const two = await (await req("/api/usage?limit=2")).json();
check("a sane limit is honoured", two.length === 2, `${two.length} rows`);

const huge = await (await req("/api/usage?limit=999999")).json();
check("the upper bound still applies", huge.length <= 1000, `${huge.length} rows`);

const junk = await (await req("/api/usage?limit=abc")).json();
check("a non-numeric limit falls back to the default", junk.length === 100, `${junk.length} rows`);

const negHours = await (await req("/api/usage/summary?hours=-5")).json();
check(
  "a negative hours window still reports the recent rows",
  negHours.totals.requests >= 105,
  `${negHours.totals.requests} requests`
);

// ────────────────────────────────────────────────────────────────────────────────
// 6. Usage retention actually prunes
// ────────────────────────────────────────────────────────────────────────────────

repos.logUsage({
  ts: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(),
  combo: null,
  model: "admin-test-ancient",
  provider: "custom",
  connectionId: conn.id,
  proxyId: null,
  status: 200,
  latencyMs: 10,
  promptTokens: 1,
  completionTokens: 1,
});

const before = (await (await req("/api/usage?limit=1000")).json()).length;
const removed = repos.pruneUsageLogs(30);
const after = (await (await req("/api/usage?limit=1000")).json()).length;
check("pruning removes rows past the retention window", removed === 1, `${removed} removed`);
check("pruning keeps the recent rows", after === before - 1, `${before} → ${after}`);
check("a retention of 0 means keep everything", repos.pruneUsageLogs(0) === 0);
check("a negative retention deletes nothing", repos.pruneUsageLogs(-5) === 0);

// ────────────────────────────────────────────────────────────────────────────────
// 7. PATCH /proxies/:id validates like POST does
// ────────────────────────────────────────────────────────────────────────────────
// The raw body used to go straight to updateProxy, so an unreachable URL or a
// type the CHECK constraint rejects could only be introduced by editing.

const badUrl = await req(`/api/proxies/${proxy.id}`, {
  method: "PATCH",
  body: JSON.stringify({ url: "not a url" }),
});
check("an unparseable proxy URL is rejected on PATCH", badUrl.status === 400, `got ${badUrl.status}`);

const badScheme = await req(`/api/proxies/${proxy.id}`, {
  method: "PATCH",
  body: JSON.stringify({ url: "ftp://example.com:21" }),
});
check("an unsupported proxy scheme is rejected on PATCH", badScheme.status === 400);

const badType = await req(`/api/proxies/${proxy.id}`, {
  method: "PATCH",
  body: JSON.stringify({ type: "gopher" }),
});
check("an unsupported proxy type is rejected on PATCH", badType.status === 400, `got ${badType.status}`);
check(
  "the rejected patch left the proxy untouched",
  repos.getProxyById(proxy.id)?.url === "http://127.0.0.1:9/",
  String(repos.getProxyById(proxy.id)?.url)
);

// Mark it tested so the reset below is observable.
repos.updateProxy(proxy.id, {
  testStatus: "ok",
  lastEgressIp: "203.0.113.1",
  lastTestedAt: new Date().toISOString(),
});

const renamed = await req(`/api/proxies/${proxy.id}`, {
  method: "PATCH",
  body: JSON.stringify({ name: "admin-test-renamed" }),
});
const renamedBody = await renamed.json();
check("a name-only patch succeeds", renamed.status === 200, `got ${renamed.status}`);
check("a name-only patch preserves the URL", renamedBody.url === "http://127.0.0.1:9/", renamedBody.url);
check("a name-only patch preserves the test verdict", renamedBody.testStatus === "ok", renamedBody.testStatus);

const moved = await req(`/api/proxies/${proxy.id}`, {
  method: "PATCH",
  body: JSON.stringify({ url: "socks5://127.0.0.1:1080" }),
});
const movedBody = await moved.json();
check("a valid URL change succeeds", moved.status === 200, `got ${moved.status}`);
check(
  "a new URL infers its type",
  movedBody.type === "socks5",
  `type=${movedBody.type} — a socks5 URL sent through an HTTP agent never connects`
);
check(
  "a new URL clears the stale test verdict",
  movedBody.testStatus === "unknown" && movedBody.lastEgressIp === null,
  `${movedBody.testStatus} / ${movedBody.lastEgressIp}`
);

// ────────────────────────────────────────────────────────────────────────────────
// 8. Secrets never leave the server
// ────────────────────────────────────────────────────────────────────────────────

const keys = await (await req("/api/keys")).json();
check("GET /keys never returns keyHash", keys.every((k: any) => !("keyHash" in k)));
check(
  "POST /keys returns the plaintext key exactly once",
  typeof key.key === "string" && key.key.length > 20 && !("keyHash" in key.apiKey)
);

const connections = await (await req("/api/connections")).json();
const shown = connections.find((x: any) => x.id === conn.id);
check("GET /connections never returns credentials", shown && !("credentials" in shown));
check("it reports only a 4-character preview", shown?.credentialPreview === "…auth", String(shown?.credentialPreview));

// ────────────────────────────────────────────────────────────────────────────────
// 9. Not-found and conflict paths
// ────────────────────────────────────────────────────────────────────────────────

check("PATCH a missing proxy is 404", (await req("/api/proxies/nope", { method: "PATCH", body: "{}" })).status === 404);
check("DELETE a missing proxy is 404", (await req("/api/proxies/nope", { method: "DELETE" })).status === 404);
check("PATCH a missing key is 404", (await req("/api/keys/nope", { method: "PATCH", body: "{}" })).status === 404);
check(
  "PATCH a missing connection is 404",
  (await req("/api/connections/nope", { method: "PATCH", body: "{}" })).status === 404
);
check("DELETE a missing combo is 404", (await req("/api/combos/nope", { method: "DELETE" })).status === 404);

// A proxy in use must not vanish from under a connection.
repos.updateConnection(conn.id, { proxyIds: [proxy.id], proxyStrategy: "none" });
const inUse = await req(`/api/proxies/${proxy.id}`, { method: "DELETE" });
check("deleting an in-use proxy is a 409", inUse.status === 409, `got ${inUse.status}`);
repos.updateConnection(conn.id, { proxyIds: [], proxyStrategy: "none" });

// ────────────────────────────────────────────────────────────────────────────────
// 10. Combo validation
// ────────────────────────────────────────────────────────────────────────────────

const badName = await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({ name: "has spaces!", strategy: "fallback", models: ["custom/x"] }),
});
check("a combo name with illegal characters is rejected", badName.status === 400);

const badStrategy = await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({ name: "admin-test-combo", strategy: "telepathy", models: ["custom/x"] }),
});
check("an unknown strategy is rejected", badStrategy.status === 400);

const badMember = await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({ name: "admin-test-combo", strategy: "fallback", models: ["no-slash"] }),
});
check("a member without provider/model is rejected", badMember.status === 400);

const unknownProvider = await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({ name: "admin-test-combo", strategy: "fallback", models: ["nosuch/model"] }),
});
check("a member naming an unknown provider is rejected", unknownProvider.status === 400);

const fusionNoJudge = await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({ name: "admin-test-combo", strategy: "fusion", models: ["custom/a", "custom/b"] }),
});
check("fusion without a judge is rejected", fusionNoJudge.status === 400);

const created = await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({
    name: "admin-test-combo",
    strategy: "fallback",
    models: ["custom/admin-test-model"],
  }),
});
check("a valid combo is created", created.status === 201, `got ${created.status}`);

const duplicate = await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({ name: "admin-test-combo", strategy: "fallback", models: ["custom/x"] }),
});
check("a duplicate combo name is a 409", duplicate.status === 409, `got ${duplicate.status}`);

// A combo name is the model id clients send, so renaming has to be reachable —
// and has to obey the same rules as creating one.
const comboRenamed = await req("/api/combos/admin-test-combo", {
  method: "PATCH",
  body: JSON.stringify({ name: "admin-test-renamed" }),
});
check("a combo can be renamed", comboRenamed.status === 200, `got ${comboRenamed.status}`);
check("the renamed combo is retrievable", repos.getComboByName("admin-test-renamed") !== null);
check("the old combo name is gone", repos.getComboByName("admin-test-combo") === null);

const patchNoName = await req("/api/combos/admin-test-renamed", {
  method: "PATCH",
  body: JSON.stringify({ description: "still here" }),
});
check("a patch without a name keeps it", patchNoName.status === 200 && repos.getComboByName("admin-test-renamed")?.description === "still here");

const badRename = await req("/api/combos/admin-test-renamed", {
  method: "PATCH",
  body: JSON.stringify({ name: "has spaces!" }),
});
check("a rename to an illegal name is rejected", badRename.status === 400, `got ${badRename.status}`);
check("the rejected rename left the combo alone", repos.getComboByName("admin-test-renamed") !== null);

await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({ name: "admin-test-taken", strategy: "fallback", models: ["custom/admin-test-model"] }),
});
const collide = await req("/api/combos/admin-test-renamed", {
  method: "PATCH",
  body: JSON.stringify({ name: "admin-test-taken" }),
});
check("renaming onto an existing combo is a 409", collide.status === 409, `got ${collide.status}`);

// ────────────────────────────────────────────────────────────────────────────────
// Cleanup
// ────────────────────────────────────────────────────────────────────────────────

await req("/api/combos/admin-test-combo", { method: "DELETE" });
await req("/api/combos/admin-test-renamed", { method: "DELETE" });
await req("/api/combos/admin-test-taken", { method: "DELETE" });
await req(`/api/proxies/${proxy.id}`, { method: "DELETE" });
repos.deleteApiKey(key.apiKey.id);
repos.deleteApiKey(bodylessId);
repos.deleteConnection(conn.id);

console.log("");
console.log(`${pass} passing, ${fail} failing`);

(await import("../src/store/db.js")).closeDb();
try {
  rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
} catch {
  // Windows can hold the WAL files briefly; a leftover temp dir is harmless.
}
process.exitCode = fail > 0 ? 1 : 0;
