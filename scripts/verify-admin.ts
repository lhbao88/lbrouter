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
// The server needs the *raw* registry entry here: /api/registry is a deliberate
// projection (the add-a-connection flow's surface), so oauth.deviceCodeUrl, the
// transport and other server-side fields are stripped from it by design. Checks
// about where traffic actually goes can only read the entry the router uses.
const { getRegistryEntry } = await import("../src/providers/index.js");
// The same rule the router and the connection test apply to a model list, so
// assertions about "what a fresh connection would test" cannot drift from it.
const { enabledModels } = await import("../src/services/models.js");
// What models are addressed by, for the endpoints below that carry no prefix.
const { prefixFor } = await import("../src/providers/prefix.js");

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

/**
 * `Response.json()` is typed `Promise<unknown>` by undici, and these assertions
 * read whatever fields the endpoint under test happens to return. Naming that
 * here keeps the cast in one place instead of at every call site.
 */
type JsonResponse = Omit<Response, "json"> & { json(): Promise<any> };

function req(path: string, init: RequestInit = {}): Promise<JsonResponse> {
  return app.request(path, {
    ...init,
    headers: { ...AUTH, ...(init.headers as Record<string, string> | undefined) },
  }) as Promise<JsonResponse>;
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
  "an account provider ships an OAuth flow or explicit password-login capability",
  registry.filter((p: any) => p.authTypes.includes("oauth")).every((p: any) => p.oauth?.flow || p.accountLogin === true),
  registry.filter((p: any) => p.authTypes.includes("oauth")).map((p: any) => `${p.id}:${p.oauth?.flow}`).join(" ")
);
check("Activepieces offers account login without API-key or OAuth-grant configuration",
  registry.some((p: any) => p.id === "activepieces" && p.accountLogin === true && p.oauth === null && p.authTypes.join(",") === "oauth"));
check(
  "the scan button is only offered where a catalogue exists",
  registry.every((p: any) => typeof p.canScanModels === "boolean") &&
    registry.find((p: any) => p.id === "openai")?.canScanModels === true
);
/**
 * The Add-a-key form shows its endpoint field from this flag, so a provider
 * whose address carries account data (Sim's workspace) has to come through with
 * it — without it the form silently omits the one field the connection needs,
 * and the connection is created only to fail every request.
 */
check(
  "a provider that needs an endpoint says so",
  registry.every((p: any) => typeof p.needsBaseUrl === "boolean") &&
    registry.find((p: any) => p.id === "sim")?.needsBaseUrl === true &&
    registry.find((p: any) => p.id === "custom")?.needsBaseUrl === true &&
    // A provider with a fixed endpoint must not be offered one.
    registry.find((p: any) => p.id === "openai")?.needsBaseUrl === false,
  registry.filter((p: any) => p.needsBaseUrl).map((p: any) => p.id).join(" ")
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
    registry.find((p: any) => p.id === "groq")?.note === null
);

/**
 * Signing in as another application is disclosed, on its own field.
 *
 * These four logins reach a subscription by presenting the identity of the app
 * that subscription was sold for — a User-Agent, an editor version, another
 * product's OAuth client id. That is worth telling the user before they connect
 * an account, and worth keeping apart from `note`, which is operational advice
 * and is read at a different moment.
 *
 * The pairs matter as much as the membership: a provider carrying a warning
 * must actually impersonate something, and one that does not must carry none, or
 * the warning becomes noise users learn to skip.
 */
{
  const impersonating = ["geminicli", "grokcli", "codex", "copilot"];
  for (const id of impersonating) {
    const entry = registry.find((p: any) => p.id === id);
    check(`${id} discloses that it signs in as another client`, /terms|breach|may be/i.test(entry?.tosWarning ?? ""), String(entry?.tosWarning).slice(0, 70));
    // Each has to name the alternative, or the warning states a risk with no
    // way to avoid it.
    check(`${id} names the risk to the account`, /suspend|limit|withdraw|revoke|block|breach|cut off/i.test(entry?.tosWarning ?? ""), String(entry?.tosWarning).slice(0, 70));
  }

  /**
   * `claudecode` is the exception, and deliberately so: brouter refuses to
   * impersonate Claude Code, so there is nothing to disclose — its `note`
   * already says the login will not serve traffic.
   */
  check("a provider that does not impersonate carries no warning", claudecode?.tosWarning === null, String(claudecode?.tosWarning));

  // An ordinary API-key provider has nothing to disclose either.
  check(
    "api-key providers carry no terms warning",
    registry.every((p: any) => p.oauth !== null || p.tosWarning === null),
    registry.filter((p: any) => p.oauth === null && p.tosWarning !== null).map((p: any) => p.id).join(", ")
  );
}


// ── the account logins beyond an API key ────────────────────────────────────
{
  const gcli = registry.find((p: any) => p.id === "geminicli");
  check("gemini cli is offered as a login", gcli?.category === "oauth" && gcli?.oauth?.flow === "pkce", `${gcli?.category} ${gcli?.oauth?.flow}`);
  // Pasting a raw Google access token would work for an hour and then die with
  // no way to refresh it, so the key field is deliberately not offered.
  check("and only as a login", JSON.stringify(gcli?.authTypes) === '["oauth"]', JSON.stringify(gcli?.authTypes));
  /**
   * The note has to tell the user what to do about the loopback redirect.
   *
   * It used to say the login was impossible on a server, which is no longer
   * true: the redirect still cannot be received there, but the URL can be
   * pasted back, so the note names that step instead.
   */
  check("with the extra step spelled out", /paste/i.test(gcli?.note ?? ""), gcli?.note);
  /**
   * Code Assist has no `GET /models`, so this was false for a long time and the
   * UI hid the scan button. It has a catalogue — `:fetchAvailableModels`, a POST
   * — and it is the one list that matters, because the account's real ids move
   * faster than any curated list (`gemini-3.8-*` did not exist when the curated
   * one was written). The executor performs the call; this asserts the UI offers it.
   */
  check("and can scan its account catalogue", gcli?.canScanModels === true);

  /**
   * Both are API-key providers with a note that says which login is NOT here.
   * `xai` does offer the account login, but as a separate connection: there is
   * no OAuth button on an API-key entry, so the note has to say where the
   * sign-in actually lives. Qwen's device flow, by contrast, is gone entirely
   * and the note says so. Without the note, "why is the login over there / where
   * is it" has no answer in the UI.
   */
  for (const id of ["xai", "qwen"]) {
    const entry = registry.find((p: any) => p.id === id);
    check(`${id} is offered with an api key`, JSON.stringify(entry?.authTypes) === '["apikey"]', JSON.stringify(entry?.authTypes));
    check(`${id} says where to get one`, /^https:\/\//.test(entry?.apiKeyUrl ?? ""), entry?.apiKeyUrl);
    check(`${id} explains the login route`, /sign in|sign-in|retired|does not publish/i.test(entry?.note ?? ""), entry?.note);
    check(`${id} can scan its own catalogue`, entry?.canScanModels === true);
  }

  // Grok Build is the account login that `xai`'s note points at: a device grant
  // against xAI's own issuer, hitting a different host than the API-key entry.
  const grokcli = registry.find((p: any) => p.id === "grokcli");
  check(
    "grok build is offered as a login",
    grokcli?.category === "oauth" && grokcli?.oauth?.flow === "device",
    `${grokcli?.category} ${grokcli?.oauth?.flow}`
  );
  check("and only as a login", JSON.stringify(grokcli?.authTypes) === '["oauth"]', JSON.stringify(grokcli?.authTypes));
  // Without offline_access xAI returns no refresh token and the connection dies
  // silently on the first expiry.
  check(
    "the scope asks for a refresh token",
    grokcli?.oauth?.scopes.includes("offline_access"),
    JSON.stringify(grokcli?.oauth?.scopes)
  );
  check("grok build can scan its own catalogue", grokcli?.canScanModels === true);

  // The device endpoints and the transport are server-side fields that the
  // /registry projection drops on purpose, so read them from the router's entry.
  const rawGrok = getRegistryEntry("grokcli");
  check(
    "the device grant lives on xai's issuer",
    /auth\.x\.ai/.test(rawGrok?.oauth?.deviceCodeUrl ?? "") &&
      /auth\.x\.ai/.test(rawGrok?.oauth?.tokenUrl ?? ""),
    `${rawGrok?.oauth?.deviceCodeUrl} ${rawGrok?.oauth?.tokenUrl}`
  );
  // The chat proxy that accepts account tokens is not api.x.ai — and it serves
  // the Responses API. `/v1/chat/completions` also authenticates there, which is
  // the trap: it bills against console credits an account-token user has none of,
  // so a current subscription comes back as "run out of credits".
  check(
    "oauth traffic goes to the chat proxy, not api.x.ai",
    /cli-chat-proxy\.grok\.com/.test(rawGrok?.transport?.baseUrl ?? "") &&
      !/api\.x\.ai/.test(rawGrok?.transport?.baseUrl ?? ""),
    String(rawGrok?.transport?.baseUrl)
  );
  check(
    "and on the responses path the subscription is honoured on",
    /\/v1\/responses$/.test(rawGrok?.transport?.baseUrl ?? "") &&
      rawGrok?.transport?.format === "openai-responses",
    `${rawGrok?.transport?.baseUrl} ${rawGrok?.transport?.format}`
  );
  // The proxy answers in SSE whatever `stream` says, so a non-streaming caller
  // needs the reassembly path the strategy layer runs on forceStream providers.
  check(
    "the proxy's SSE-only replies are reassembled",
    rawGrok?.transport?.forceStream === true && rawGrok?.transport?.executor === "grokcli",
    `${rawGrok?.transport?.forceStream} ${rawGrok?.transport?.executor}`
  );
  /**
   * Console model ids are not served here, and the order matters as much as the
   * membership: the connection test speaks for whatever is enabled first, so a
   * curated list leading with an id the plan may not cover reports a broken
   * connection when only the model was wrong.
   */
  check(
    "the curated models are the ones the CLI proxy serves",
    (rawGrok?.models ?? []).some((m) => m.id === "grok-4.6") &&
      !(rawGrok?.models ?? []).some((m) => /^grok-4-fast|^grok-code-fast|^grok-4$/.test(m.id)),
    (rawGrok?.models ?? []).map((m) => m.id).join(",")
  );
  check(
    "leading with the one the proxy advertises",
    enabledModels(rawGrok?.models ?? [])[0]?.id === "grok-4.6",
    enabledModels(rawGrok?.models ?? [])[0]?.id
  );
  // Tier-dependent ids ship listed but off: a plan that does not cover one answers
  // 402 "run out of credits" on an account whose subscription is current.
  check(
    "and the tier-dependent ones switched off",
    (rawGrok?.models ?? []).find((m) => m.id === "grok-build-0.1")?.enabled === false,
    (rawGrok?.models ?? []).filter((m) => m.enabled === false).map((m) => m.id).join(",")
  );
  // cli-chat-proxy rejects a client it cannot identify ("version (none) is
  // outdated"), so the entry has to carry the grok-shell headers or every test
  // and request fails with the token itself being fine.
  check(
    "grok build presents a client version the proxy accepts",
    /^\d+\.\d+\.\d+$/.test(rawGrok?.transport?.headers?.["x-grok-client-version"] ?? ""),
    rawGrok?.transport?.headers?.["x-grok-client-version"]
  );
  check(
    "and identifies itself as grok-shell",
    rawGrok?.transport?.headers?.["x-grok-client-identifier"] === "grok-shell",
    rawGrok?.transport?.headers?.["x-grok-client-identifier"]
  );
  /**
   * The floor below which the proxy answers `HTTP 426 ... is outdated`.
   *
   * Asserted as a floor and not an equality: the value is meant to move forward
   * as the CLI ships, so pinning the exact string would fail the next legitimate
   * bump. What must never come back is a version under 1.0.13 — the value that
   * was working, went stale, and made every Grok model fail with an error that
   * reads like an account problem.
   */
  const grokVersion = (rawGrok?.transport?.headers?.["x-grok-client-version"] ?? "").split(".").map(Number);
  check(
    "with a version above the floor the proxy enforces",
    grokVersion.length === 3 && grokVersion.every((n) => Number.isFinite(n)) &&
      (grokVersion[0] > 1 || (grokVersion[0] === 1 && grokVersion[1] >= 0 && grokVersion[2] >= 13)),
    rawGrok?.transport?.headers?.["x-grok-client-version"]
  );
  // The same version has to be in both places the proxy reads it: it compares the
  // client-version header against the User-Agent, and a mismatch is its own
  // rejection — which is why the registry holds one constant rather than two
  // literals that drift.
  check(
    "and both headers carrying that one version",
    rawGrok?.transport?.headers?.["User-Agent"] ===
      `xai-grok-workspace/${rawGrok?.transport?.headers?.["x-grok-client-version"]}`,
    rawGrok?.transport?.headers?.["User-Agent"]
  );

  /**
   * Codex's redirect allow-list holds exactly one URI — localhost:1455/auth/callback,
   * the port its own CLI listens on — so the authorize call comes back
   * invalid_authorize_request for any redirect brouter would host itself. It
   * borrows that port for the length of the login instead, and keeps OpenAI's
   * account device flow as the fallback for when the port is taken or the browser
   * is on another machine.
   */
  const rawCodex = getRegistryEntry("codex");
  check(
    "codex signs in on the redirect its client actually allows",
    rawCodex?.oauth?.flow === "pkce" &&
      rawCodex?.oauth?.loopbackRedirect?.port === 1455 &&
      rawCodex?.oauth?.loopbackRedirect?.path === "/auth/callback",
    `${rawCodex?.oauth?.flow} ${JSON.stringify(rawCodex?.oauth?.loopbackRedirect)}`
  );
  check(
    "and asks for the claims the backend needs",
    rawCodex?.oauth?.extraAuthParams?.id_token_add_organizations === "true" &&
      rawCodex?.oauth?.extraAuthParams?.codex_cli_simplified_flow === "true",
    JSON.stringify(rawCodex?.oauth?.extraAuthParams)
  );
  check(
    "with the device flow held in reserve",
    rawCodex?.oauth?.fallback?.flow === "device" &&
      rawCodex?.oauth?.fallback?.deviceProtocol === "openai",
    `${rawCodex?.oauth?.fallback?.flow} ${rawCodex?.oauth?.fallback?.deviceProtocol}`
  );
  check(
    "codex device auth is OpenAI's own issuer",
    /auth\.openai\.com/.test(rawCodex?.oauth?.fallback?.deviceCodeUrl ?? "") &&
      /deviceauth\/usercode$/.test(rawCodex?.oauth?.fallback?.deviceCodeUrl ?? ""),
    rawCodex?.oauth?.fallback?.deviceCodeUrl
  );
  /**
   * A ChatGPT account is served Codex's own model ids and answers `400 The '<id>'
   * model is not supported when using Codex with a ChatGPT account` for every
   * public OpenAI one — so a list curated from the API docs failed the connection's
   * own test and every request after it.
   */
  check(
    "the curated codex models are the ones a ChatGPT account can use",
    (rawCodex?.models ?? []).length > 0 &&
      !(rawCodex?.models ?? []).some((m) => ["gpt-5", "gpt-5-codex", "codex-mini-latest"].includes(m.id)),
    (rawCodex?.models ?? []).map((m) => m.id).join(",")
  );
  // The backend publishes a `visibility` per model; the hidden ones (a reserve
  // model, the automatic review model) are listed but must not be what a test or
  // the balancer reaches for first.
  check(
    "with the hidden ones listed but off",
    (rawCodex?.models ?? []).find((m) => m.id === "gpt-reserve")?.enabled === false &&
      !["gpt-reserve", "codex-auto-review"].includes(enabledModels(rawCodex?.models ?? [])[0]?.id ?? ""),
    enabledModels(rawCodex?.models ?? [])[0]?.id
  );
  // Its catalogue is a sibling of the responses path, not a `/models` collection
  // under it, and the executor reads it — so the dashboard has to offer the scan.
  check(
    "and a catalogue the dashboard can scan",
    registry.find((p: any) => p.id === "codex")?.canScanModels === true &&
      /backend-api\/codex\/models$/.test(rawCodex?.transport?.modelsUrl ?? ""),
    rawCodex?.transport?.modelsUrl
  );

  // Gemini CLI now presents Antigravity's client — Google refuses the old
  // gemini-cli client for individuals. The client id is the tell (Antigravity's
  // is a different number than gemini-cli's 681255809395 one).
  const rawGemini = getRegistryEntry("geminicli");
  check(
    "gemini cli signs in as the Antigravity client",
    rawGemini?.oauth?.clientId?.startsWith("1071006060591-") === true &&
      rawGemini?.oauth?.clientId !== "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com",
    rawGemini?.oauth?.clientId
  );
  check(
    "and asks for the Antigravity-only scopes",
    (rawGemini?.oauth?.scopes ?? []).some((s) => /cclog|experimentsandconfigs/.test(s)),
    JSON.stringify(rawGemini?.oauth?.scopes)
  );

  // Perch signs in through a Supabase-brokered browser PKCE grant and refreshes
  // with a JSON body, so it declares both its own flow and its own refresh
  // protocol — and, because the redirect is a loopback on the user's machine,
  // that a public deployment needs the paste-back fallback.
  const rawPerch = getRegistryEntry("perch");
  check(
    "Perch is a bespoke loopback-login, JSON-refresh provider",
    rawPerch?.oauth?.flow === "perch" &&
      rawPerch?.oauth?.refreshProtocol === "perch" &&
      rawPerch?.oauth?.publicDeployment === "manual",
    `${rawPerch?.oauth?.flow} ${rawPerch?.oauth?.refreshProtocol} ${rawPerch?.oauth?.publicDeployment}`
  );
  // Perch forbids third-party use of its hosted models ("direct API access is not
  // included", enforced as perch_surface_required), so it is offered to no one —
  // but the entry must still resolve for any connection made before that was known.
  check("Perch is hidden from the provider pickers", rawPerch?.hidden === true, String(rawPerch?.hidden));
  check("but still resolves by id", getRegistryEntry("perch") !== null);
  check(
    "and the registry projection carries the hidden flag",
    registry.find((p: any) => p.id === "perch")?.hidden === true,
    String(registry.find((p: any) => p.id === "perch")?.hidden)
  );
}

// ────────────────────────────────────────────────────────────────────────────────
// 2b. A compatible endpoint has a name of its own
// ────────────────────────────────────────────────────────────────────────────────
/**
 * One registry entry stands for every OpenAI-compatible server, so without a
 * name of its own every gateway in the list is titled "OpenAI-compatible" and
 * the only way to tell MiniMax from NVIDIA is to read the URL. The name belongs
 * to the endpoint, not to the key — two keys against one gateway are one
 * endpoint with one name.
 */
{
  const created = await (
    await req("/api/connections", {
      method: "POST",
      body: JSON.stringify({
        provider: "custom",
        endpointName: "MiniMax",
        baseUrl: "https://api.minimax.io/v1",
        credentials: { apiKey: "k" },
      }),
    })
  ).json();

  check("a compatible connection keeps the endpoint name it was given", created.endpointName === "MiniMax", String(created.endpointName));

  // A second key on the same URL inherits it, so one gateway never appears as
  // two groups with two spellings.
  const secondKey = await (
    await req("/api/connections", {
      method: "POST",
      body: JSON.stringify({
        provider: "custom",
        baseUrl: "https://api.minimax.io/v1",
        credentials: { apiKey: "k2" },
      }),
    })
  ).json();
  check("a second key on that endpoint inherits its name", secondKey.endpointName === "MiniMax", String(secondKey.endpointName));

  // The combo picker heads the group with it, which is what makes the choice
  // readable — two endpoints of one registry entry must not merge.
  const groups = await (await req("/api/combos/available-models")).json();
  const named = groups.filter((g: any) => g.providerName === "MiniMax");
  check("the combo picker is headed by the endpoint name", named.length === 1, JSON.stringify(groups.map((g: any) => g.providerName)));

  // Renaming is a statement about the endpoint, so every key on it follows.
  const renamed = await (
    await req(`/api/connections/${secondKey.id}`, {
      method: "PATCH",
      body: JSON.stringify({ endpointName: "MiniMax (prod)" }),
    })
  ).json();
  check("renaming reaches the connection it was sent to", renamed.endpointName === "MiniMax (prod)", String(renamed.endpointName));
  check(
    "and every other key on the same endpoint",
    repos.getConnectionById(created.id)?.endpointName === "MiniMax (prod)",
    String(repos.getConnectionById(created.id)?.endpointName)
  );

  /**
   * Re-pointing the URL moves the whole endpoint.
   *
   * The URL is the identity the dashboard groups by, so changing it on one key
   * alone would leave its siblings answering at the old address and split one
   * endpoint into two groups — with the name stranded on the half the user was
   * not editing.
   */
  const moved = await (
    await req(`/api/connections/${secondKey.id}`, {
      method: "PATCH",
      body: JSON.stringify({ baseUrl: "https://api.minimax.io/v1" }),
    })
  ).json();
  check("re-pointing reaches the connection it was sent to", moved.baseUrl?.startsWith("https://api.minimax.io"), String(moved.baseUrl));
  check(
    "and carries the other keys on that endpoint with it",
    repos.getConnectionById(created.id)?.baseUrl === moved.baseUrl,
    `${repos.getConnectionById(created.id)?.baseUrl} vs ${moved.baseUrl}`
  );
  check(
    "so the endpoint stays one group in the picker",
    (await (await req("/api/combos/available-models")).json()).filter((g: any) => g.providerName === "MiniMax (prod)").length === 1
  );

  // Clearing it is allowed and means "no name", not "keep the old one".
  const cleared = await (
    await req(`/api/connections/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ endpointName: "" }),
    })
  ).json();
  check("the name can be cleared", cleared.endpointName === null, String(cleared.endpointName));

  // Pacing: an API-key connection projects the no-pacing default and can be
  // given an explicit override that survives a round trip, then reset with null.
  check("an api-key connection defaults to no pacing", cleared.pacingEffective?.maxConcurrent === 0 && cleared.pacing === null, JSON.stringify(cleared.pacingEffective));

  const paced = await (
    await req(`/api/connections/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ pacing: { maxConcurrent: 2, minGapMs: 300, jitterMs: 150.9 } }),
    })
  ).json();
  check("a pacing override is stored and projected", paced.pacing?.maxConcurrent === 2 && paced.pacingEffective?.maxConcurrent === 2, JSON.stringify(paced.pacing));
  check("pacing values are normalized (fractional floored)", paced.pacing?.jitterMs === 150, String(paced.pacing?.jitterMs));
  check("a stored override survives reload from the db", repos.getConnectionById(created.id)?.pacing?.minGapMs === 300, JSON.stringify(repos.getConnectionById(created.id)?.pacing));

  const reset = await (
    await req(`/api/connections/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ pacing: null }),
    })
  ).json();
  check("pacing:null clears the override back to the default", reset.pacing === null && reset.pacingEffective?.maxConcurrent === 0, JSON.stringify(reset.pacing));

  // A provider note is written through one key and copied to every sibling on
  // the same endpoint, because the dashboard shows one note per provider.
  const noted = await (
    await req(`/api/connections/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ note: "Paid plan — primary, resets monthly" }),
    })
  ).json();
  check("a provider note is stored", noted.note === "Paid plan — primary, resets monthly", String(noted.note));
  check(
    "and copied to the other keys on the same endpoint",
    repos.getConnectionById(secondKey.id)?.note === "Paid plan — primary, resets monthly",
    String(repos.getConnectionById(secondKey.id)?.note)
  );
  // Clearing it clears every key on the endpoint too.
  const noteCleared = await (
    await req(`/api/connections/${secondKey.id}`, {
      method: "PATCH",
      body: JSON.stringify({ note: "" }),
    })
  ).json();
  check("a note can be cleared", noteCleared.note === "", String(noteCleared.note));
  check(
    "and clearing reaches the siblings",
    repos.getConnectionById(created.id)?.note === "",
    String(repos.getConnectionById(created.id)?.note)
  );

  // A fixed-endpoint provider has no such field, and saying so beats silently
  // storing a name nothing will ever read.
  const fixed = repos.createConnection({
    provider: "groq", label: "no-name-here", authType: "apikey",
    credentials: { apiKey: "k" }, models: [{ id: "x", name: "X" }],
  });
  const refused = await req(`/api/connections/${fixed.id}`, {
    method: "PATCH",
    body: JSON.stringify({ endpointName: "nope" }),
  });
  check("a fixed-endpoint provider refuses an endpoint name", refused.status === 400, `got ${refused.status}`);

  // A fixed-endpoint provider still takes a note, and it spans every key of that
  // provider (grouped by registry id, since there is no URL to group by).
  const fixedSecond = repos.createConnection({
    provider: "groq", label: "second-groq", authType: "apikey",
    credentials: { apiKey: "k2" }, models: [{ id: "y", name: "Y" }],
  });
  const fixedNoted = await (
    await req(`/api/connections/${fixed.id}`, {
      method: "PATCH",
      body: JSON.stringify({ note: "Shared Groq account" }),
    })
  ).json();
  check("a fixed-endpoint provider stores a note", fixedNoted.note === "Shared Groq account", String(fixedNoted.note));
  check(
    "the note spans every key of that provider",
    repos.getConnectionById(fixedSecond.id)?.note === "Shared Groq account",
    String(repos.getConnectionById(fixedSecond.id)?.note)
  );

  for (const id of [created.id, secondKey.id, fixed.id, fixedSecond.id]) repos.deleteConnection(id);
}

// ── A compatible endpoint can be scanned ─────────────────────────────────
// It is the one provider whose catalogue *must* be discovered, so offering no
// "Scan from provider" button for it was backwards. The flag the dashboard reads
// is derived from the registry, so it is asserted there rather than in the UI.
{
  const registry = await (await req("/api/registry")).json();
  for (const id of ["custom", "custom-anthropic", "custom-responses"]) {
    const entry = registry.find((p: any) => p.id === id);
    check(`${id} can scan its models`, entry?.canScanModels === true, String(entry?.canScanModels));
    // Each needs an endpoint URL, its own name and prefix per connection.
    check(`${id} is a compatible endpoint`, entry?.compatibleEndpoint === true, String(entry?.compatibleEndpoint));
    check(`${id} asks for a Base URL`, entry?.needsBaseUrl === true, String(entry?.needsBaseUrl));
  }
  const respFormat = registry.find((p: any) => p.id === "custom-responses")?.format;
  check("custom-responses speaks the Responses format", respFormat === "openai-responses", String(respFormat));
}

// ────────────────────────────────────────────────────────────────────────────────
// 2c. Two compatible endpoints must not share a model address
// ────────────────────────────────────────────────────────────────────────────────
/**
 * The reported bug: every openai-compatible endpoint shares the registry alias
 * `custom`, so two gateways both serving `deepseek-v4.1-flash` both produced
 * `custom/deepseek-v4.1-flash`. A combo member or a client's `model` field could
 * not say which server was meant, and the request went to whichever the balancer
 * happened to pick.
 */
{
  const make = async (name: string, url: string, models: string[]) =>
    await (
      await req("/api/connections", {
        method: "POST",
        body: JSON.stringify({
          provider: "custom", endpointName: name, baseUrl: url,
          credentials: { apiKey: "k" }, models: models.map((id) => ({ id, name: id })),
        }),
      })
    ).json();

  const alpha = await make("Alpha", "https://alpha.example.com/v1", ["deepseek-v4.1-flash"]);
  const beta = await make("Beta", "https://beta.example.com/v1", ["deepseek-v4.1-flash"]);

  check("an endpoint is given a prefix of its own", alpha.modelPrefix === "alpha", String(alpha.modelPrefix));
  check("and a second one gets a different prefix", beta.modelPrefix === "beta", String(beta.modelPrefix));

  /**
   * A provider that asks for an endpoint gets one stored exactly as typed.
   *
   * Sim is the case: its workspace is in the path, so the compatible entries'
   * "complete the URL with /chat/completions" rule would corrupt the address
   * rather than complete it. The server keeps the two apart by `needsBaseUrl`
   * (a request) versus the compatible ids (a rewrite).
   */
  const simConn = await req("/api/connections", {
    method: "POST",
    body: JSON.stringify({
      provider: "sim",
      baseUrl: "https://www.sim.ai/w/ws_admin_test",
      credentials: { apiKey: "k" },
    }),
  });
  check("a provider that needs an endpoint may be given one", simConn.status === 201, `got ${simConn.status}`);
  const simCreated = await simConn.json();
  check(
    "and its URL is stored as typed, not completed",
    simCreated.baseUrl === "https://www.sim.ai/w/ws_admin_test",
    String(simCreated.baseUrl)
  );
  check("with no endpoint name or prefix of its own", !simCreated.modelPrefix, String(simCreated.modelPrefix));
  // The prefix is the registry alias: one address, one provider.
  check("addressed under the provider's own alias", simCreated.modelPrefixInUse === "sim", String(simCreated.modelPrefixInUse));

  // ...and a fixed provider still may not be given one.
  const fixedRefused = await req("/api/connections", {
    method: "POST",
    body: JSON.stringify({ provider: "openai", baseUrl: "https://evil.example.com", credentials: { apiKey: "k" } }),
  });
  check("a fixed provider still refuses a baseUrl", fixedRefused.status === 400, `got ${fixedRefused.status}`);
  check("and says so", /fixed endpoint/i.test((await fixedRefused.json()).error ?? ""), "no explanation");

  // And one that needs it may not omit it — the connection would be created
  // only to fail every request, which reads as a bad key.
  const simNoUrl = await req("/api/connections", {
    method: "POST",
    body: JSON.stringify({ provider: "sim", credentials: { apiKey: "k" } }),
  });
  check("a provider that needs an endpoint is refused without one", simNoUrl.status === 400, `got ${simNoUrl.status}`);

  // The same model id on two servers must resolve to two distinct addresses.
  const listing = await (await req("/api/combos/available-models")).json();
  const alphaGroup = listing.find((g: any) => g.connectionId === alpha.id);
  const betaGroup = listing.find((g: any) => g.connectionId === beta.id);
  check("each endpoint's models carry its own prefix", alphaGroup?.models?.[0]?.value === "alpha/deepseek-v4.1-flash" && betaGroup?.models?.[0]?.value === "beta/deepseek-v4.1-flash", `${alphaGroup?.models?.[0]?.value} | ${betaGroup?.models?.[0]?.value}`);
  check("so the same model id is two distinct entries", alphaGroup?.models?.[0]?.value !== betaGroup?.models?.[0]?.value);

  /**
   * A failed scan must leave the connection's model list exactly as it was.
   *
   * Reported from production: Cloudflare ids were typed by hand, Scan was
   * pressed, and the list went empty. `discoverModels` reports
   * `source: "registry"` when the catalogue could not be read, and merging that
   * fallback over the connection replaced the operator's ids with the registry's
   * (empty) curated set. Only a real `provider` answer may overwrite the list.
   */
  const manual = await req("/api/connections", {
    method: "POST",
    body: JSON.stringify({
      provider: "cloudflare",
      label: "cf-manual",
      credentials: { apiKey: "acct:tok" },
      models: [{ id: "@cf/meta/llama-3.1-8b-instruct", name: "Llama 3.1 8B Instruct" }],
    }),
  });
  check("a connection may be created with hand-typed models", manual.status === 201, `got ${manual.status}`);
  const manualConn = await manual.json();

  // Point it at a host that cannot answer a catalogue GET, so the scan falls
  // back to the registry list — the failing case, reproduced offline.
  repos.updateConnection(manualConn.id, { baseUrl: "http://127.0.0.1:9/cannot/serve" });
  const scanBody = await (await req(`/api/connections/${manualConn.id}/models/refresh`, { method: "POST" })).json();
  const keptModels = repos.getConnectionById(manualConn.id)?.models ?? [];
  check("a scan that read nothing reports a non-provider source", scanBody.source !== "provider", String(scanBody.source));
  check(
    "it keeps the hand-typed model instead of erasing it",
    keptModels.length === 1 && keptModels[0]?.id === "@cf/meta/llama-3.1-8b-instruct",
    JSON.stringify(keptModels)
  );
  check("and the response echoes that kept list", scanBody.models?.length === 1, JSON.stringify(scanBody.models));
  repos.deleteConnection(manualConn.id);

  // A prefix may not steal a registry alias, or `groq/llama-…` becomes ambiguous.
  const clash = await req("/api/connections", {
    method: "POST",
    body: JSON.stringify({
      provider: "custom", endpointName: "Impostor", baseUrl: "https://impostor.example.com/v1",
      modelPrefix: "groq", credentials: { apiKey: "k" },
    }),
  });
  check("a prefix that collides with a real provider is refused", clash.status === 400, `got ${clash.status}`);
  check("and the refusal explains why", /already used/i.test((await clash.json()).error ?? ""));

  // Two keys on one endpoint share the prefix, so a combo reaches both.
  const alphaSecond = await make("Alpha", "https://alpha.example.com/v1", ["deepseek-v4.1-flash"]);
  check("a second key on a known endpoint inherits its prefix", alphaSecond.modelPrefix === "alpha", String(alphaSecond.modelPrefix));

  /**
   * And a second key cannot *pick* a different one.
   *
   * The prefix belongs to the endpoint, so a key added to one that exists has
   * nothing to choose. Accepting the value and storing the endpoint's own would
   * be worse than refusing it: the caller would believe their models answer at
   * an address they do not.
   */
  const conflicting = await req("/api/connections", {
    method: "POST",
    body: JSON.stringify({
      provider: "custom", baseUrl: "https://alpha.example.com/v1",
      modelPrefix: "something-else", credentials: { apiKey: "k" },
    }),
  });
  check("a second key may not give the endpoint a different prefix", conflicting.status === 400, `got ${conflicting.status}`);
  check(
    "and the refusal names the prefix actually in use",
    /already uses the prefix "alpha"/.test((await conflicting.json()).error ?? ""),
    String((await req("/api/connections", { method: "POST", body: JSON.stringify({ provider: "custom", baseUrl: "https://alpha.example.com/v1", modelPrefix: "x", credentials: { apiKey: "k" } }) })).status)
  );

  // Sending the endpoint's own prefix again is not a conflict — that is what the
  // dashboard does when it has the field in hand.
  const repeated = await make("Alpha", "https://alpha.example.com/v1", ["deepseek-v4.1-flash"]);
  check("re-sending the endpoint's own prefix is accepted", repeated.modelPrefix === "alpha", String(repeated.modelPrefix));

  // A hand-picked prefix is honoured when it is free.
  const chosen = await (
    await req("/api/connections", {
      method: "POST",
      body: JSON.stringify({
        provider: "custom", endpointName: "Whatever", baseUrl: "https://gamma.example.com/v1",
        modelPrefix: "gamma-x", credentials: { apiKey: "k" },
      }),
    })
  ).json();
  check("a supplied prefix is used as given", chosen.modelPrefix === "gamma-x", String(chosen.modelPrefix));

  // An unusable one is rejected rather than silently replaced.
  const bad = await req("/api/connections", {
    method: "POST",
    body: JSON.stringify({
      provider: "custom", endpointName: "Bad", baseUrl: "https://bad.example.com/v1",
      modelPrefix: "Not Valid!", credentials: { apiKey: "k" },
    }),
  });
  check("an unusable prefix is refused", bad.status === 400, `got ${bad.status}`);

  /**
   * The prefix is an address: a combo stores it and so does every client
   * config, so it must not be rewritable after the fact.
   */
  const rename = await req(`/api/connections/${alpha.id}`, {
    method: "PATCH",
    body: JSON.stringify({ modelPrefix: "renamed" }),
  });
  check("the prefix cannot be edited", rename.status === 400, `got ${rename.status}`);
  check("and the attempt explains the consequence", /cannot be changed/i.test((await rename.json()).error ?? ""));

  // Renaming the *display* name must not move the address.
  const displayRename = await (
    await req(`/api/connections/${alpha.id}`, {
      method: "PATCH",
      body: JSON.stringify({ endpointName: "Alpha renamed" }),
    })
  ).json();
  check("renaming the endpoint leaves the prefix alone", displayRename.modelPrefix === "alpha" && displayRename.endpointName === "Alpha renamed", `${displayRename.modelPrefix} / ${displayRename.endpointName}`);

  // The suggested value is free and derived from the name.
  const suggestion = await (await req("/api/endpoint-prefix?name=MiniMax%20Gateway&provider=custom")).json();
  check("the suggestion is derived from the name", suggestion.suggested === "minimax-gateway", String(suggestion.suggested));
  check("and it lists what is already taken", Array.isArray(suggestion.taken) && suggestion.taken.includes("alpha"), JSON.stringify(suggestion.taken?.slice(0, 5)));

  const clashing = await (await req("/api/endpoint-prefix?name=Alpha&provider=custom")).json();
  check("a name whose suffix is taken gets a numbered suggestion", clashing.suggested === "alpha-2", String(clashing.suggested));

  // /v1/models publishes both addresses, which is what a client reads. It is a
  // client-facing endpoint, so it authenticates with an API key rather than the
  // admin password.
  const madeKey = await (await req("/api/keys", { method: "POST", body: JSON.stringify({ label: "prefix-check" }) })).json();
  const listed: any = await (
    await app.request("/v1/models", { headers: { Authorization: `Bearer ${madeKey.key}` } })
  ).json();
  const ids = listed.data.map((m: any) => m.id);
  repos.deleteApiKey(madeKey.apiKey.id);
  check("both endpoints are listed under their own prefix", ids.includes("alpha/deepseek-v4.1-flash") && ids.includes("beta/deepseek-v4.1-flash"), ids.filter((i: string) => /deepseek/.test(i)).join(","));

  /**
   * And the prefix has to actually route, not merely be displayed.
   *
   * This is the point of the whole change: naming `alpha/…` must reach Alpha
   * and nothing else. Before it, both endpoints answered to `custom` and the
   * request went to whichever the balancer picked.
   */
  const { resolveTargets } = await import("../src/strategies/resolve.js");
  const alphaTargets = resolveTargets("alpha/deepseek-v4.1-flash").targets;
  const betaTargets = resolveTargets("beta/deepseek-v4.1-flash").targets;
  /**
   * Every target must be on Alpha's URL. Two keys on one endpoint share its
   * prefix by design — they are the same server — so the count is not the
   * assertion; which *endpoints* appear is.
   */
  const onAlpha = alphaTargets.every((t) => t.connection.baseUrl === alpha.baseUrl);
  check("a prefix routes only to its own endpoint", onAlpha && alphaTargets.length > 0, alphaTargets.map((t) => t.connection.baseUrl).join(", "));
  check("and never to the sibling endpoint", !alphaTargets.some((t) => t.connection.baseUrl === beta.baseUrl));
  check("so the same model id reaches two different servers", betaTargets.length > 0 && !betaTargets.some((t) => t.connection.baseUrl === alpha.baseUrl), betaTargets.map((t) => t.connection.baseUrl).join(", "));

  // The shared alias still reaches both, so nothing written before this broke.
  const legacyTargets = resolveTargets("custom/deepseek-v4.1-flash").targets;
  const endpoints = new Set(legacyTargets.map((t) => t.connection.baseUrl));
  check(
    "the shared alias still reaches every compatible endpoint",
    endpoints.has(alpha.baseUrl) && endpoints.has(beta.baseUrl) && endpoints.size === 3,
    [...endpoints].join(", ")
  );

  // A model the endpoint does not list is a clear error, not a wrong server.
  let mismatch: any = null;
  try {
    resolveTargets("alpha/no-such-model");
  } catch (error: any) {
    mismatch = error;
  }
  check("a model the endpoint lacks does not resolve", mismatch?.status === 404, String(mismatch?.message).slice(0, 80));
  check("and the message names the endpoint", /alpha/.test(mismatch?.message ?? ""), String(mismatch?.message).slice(0, 80));

  /**
   * A target reached through a prefix reports itself under that prefix.
   *
   * The registry id for every compatible endpoint is `custom`, so an upstream
   * error built from it would not say which gateway failed — and it is not what
   * the caller typed either.
   */
  const addressed = resolveTargets("alpha/deepseek-v4.1-flash").targets;
  check("a prefixed target carries the address the caller used", addressed.every((t) => t.address === "alpha/deepseek-v4.1-flash"), addressed.map((t) => t.address).join(", "));
  const viaAlias = resolveTargets("oai/gpt-4o").targets;
  check("a registry target needs no such label", viaAlias.every((t) => t.address === undefined), String(viaAlias[0]?.address));

  /**
   * A prefixed endpoint is a valid combo member.
   *
   * The picker offers `alpha/deepseek-v4.1-flash`, so accepting it is the whole
   * point — validation only consulted the registry and refused every prefixed
   * member as an "Unknown provider", which made a combo unable to name the
   * models the UI had just listed.
   */
  const prefixedCombo = await (
    await req("/api/combos", {
      method: "POST",
      body: JSON.stringify({ name: "prefixed-members", strategy: "fallback", models: ["alpha/deepseek-v4.1-flash", "oai/gpt-4o"] }),
    })
  ).json();
  check("a prefixed endpoint can be a combo member", prefixedCombo.models?.includes("alpha/deepseek-v4.1-flash"), JSON.stringify(prefixedCombo.error ?? prefixedCombo.models));

  // A prefix that does not exist is still a mistake worth reporting.
  const bogusPrefix = await (await req("/api/combos", {
    method: "POST",
    body: JSON.stringify({ name: "bogus-prefix", strategy: "fallback", models: ["nope/gpt-4o"] }),
  })).json();
  check("an unknown prefix is still refused", /Unknown provider/.test(bogusPrefix.error ?? ""), String(bogusPrefix.error));

  // And a model the endpoint does not serve is caught while the combo is built,
  // rather than at the first request that routes through it.
  const unserved = await (await req("/api/combos", {
    method: "POST",
    body: JSON.stringify({ name: "unserved", strategy: "fallback", models: ["alpha/not-on-alpha"] }),
  })).json();
  check("a model the endpoint lacks is refused at combo time", /does not serve/.test(unserved.error ?? ""), String(unserved.error));

  await req("/api/combos/prefixed-members", { method: "DELETE" });

  // ── The endpoint as a whole, addressed by its URL ─────────────────────
  // The prefix and the name describe the endpoint, not the key, so they are
  // written through a route that takes the URL and reaches every key on it.
  {
    const read = await (await req(`/api/endpoints?baseUrl=${encodeURIComponent(alpha.baseUrl)}`)).json();
    /**
     * Counted from the database rather than hard-coded: the number of keys on
     * Alpha is whatever the checks above left there, and pinning it would make
     * this assertion a record of the test's own run order instead of a fact
     * about the route.
     */
    const alphaKeys = repos.getAllConnections().filter((c) => c.baseUrl === alpha.baseUrl).length;
    check("an endpoint can be read by its URL", read.modelPrefix === "alpha" && read.keys === alphaKeys && alphaKeys > 1, `${read.modelPrefix} / ${read.keys} vs ${alphaKeys}`);

    const missing = await req("/api/endpoints?baseUrl=https%3A%2F%2Fnope.example.com%2Fv1");
    check("an unknown endpoint URL is a 404", missing.status === 404, `got ${missing.status}`);

    // Renaming through the endpoint route reaches every key on it, and must not
    // disturb the address — the display name is free to change, the prefix is not.
    const renamedEndpoint = await (
      await req("/api/endpoints", {
        method: "PATCH",
        body: JSON.stringify({ baseUrl: alpha.baseUrl, endpointName: "Alpha Group" }),
      })
    ).json();
    check("renaming an endpoint reaches the endpoint", renamedEndpoint.endpointName === "Alpha Group", String(renamedEndpoint.endpointName));
    check(
      "and every key on it",
      repos.getAllConnections().filter((c) => c.baseUrl === alpha.baseUrl).every((c) => c.endpointName === "Alpha Group")
    );
    check(
      "the prefix is untouched by a rename",
      repos.getAllConnections().filter((c) => c.baseUrl === alpha.baseUrl).every((c) => c.modelPrefix === "alpha")
    );

    // One group in the picker, still addressed under the same prefix.
    const after = await (await req("/api/combos/available-models")).json();
    const group = after.find((g: any) => g.connectionId === alpha.id);
    check("the renamed endpoint stays one group", after.filter((g: any) => g.providerName === "Alpha Group").length === 1);
    check("and its models keep their prefix", group?.models?.[0]?.value === "alpha/deepseek-v4.1-flash", String(group?.models?.[0]?.value));

    // An endpoint with a prefix refuses a different one through this route too.
    const refuseRename = await req("/api/endpoints", {
      method: "PATCH",
      body: JSON.stringify({ baseUrl: alpha.baseUrl, modelPrefix: "renamed" }),
    });
    check("the endpoint route also refuses a prefix change", refuseRename.status === 400, `got ${refuseRename.status}`);

    /**
     * An endpoint created before prefixes existed has none, and falls back to
     * the registry alias. Giving it one is a fix, so it is allowed — once.
     */
    const legacy = repos.createConnection({
      provider: "custom", label: "legacy", authType: "apikey",
      credentials: { apiKey: "k" }, baseUrl: "https://legacy.example.com/v1",
      endpointName: "Legacy", modelPrefix: "",
      proxyIds: [], proxyStrategy: "none", enabled: true, cooldownUntil: null,
      lastError: null, weight: 1, priority: 0,
      models: [{ id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash" }],
    });
    check("an endpoint with no prefix falls back to the alias", prefixFor(legacy) === "custom", prefixFor(legacy));

    const adopted = await (
      await req("/api/endpoints", {
        method: "PATCH",
        body: JSON.stringify({ baseUrl: "https://legacy.example.com/v1", modelPrefix: "legacy-gw" }),
      })
    ).json();
    check("a prefix can be given to an endpoint that predates them", adopted.modelPrefix === "legacy-gw", String(adopted.modelPrefix));
    check("and it applies to every key on it", repos.getConnectionById(legacy.id)?.modelPrefix === "legacy-gw", String(repos.getConnectionById(legacy.id)?.modelPrefix));

    const secondAdopt = await req("/api/endpoints", {
      method: "PATCH",
      body: JSON.stringify({ baseUrl: "https://legacy.example.com/v1", modelPrefix: "different" }),
    });
    check("but not a second time", secondAdopt.status === 400, `got ${secondAdopt.status}`);

    repos.deleteConnection(legacy.id);
  }

  /**
   * ── The endpoint's request headers ─────────────────────────────────────
   *
   * Written through the endpoint route, like the name and prefix: they describe
   * what the server requires of every caller, so one key must not be able to
   * diverge from its siblings. The names brouter owns are refused because they
   * would replace the credential's auth header or the JSON content type.
   */
  {
    const wrongShape = await req("/api/connections", {
      method: "POST",
      body: JSON.stringify({ provider: "custom", baseUrl: "https://hdrs.example.com/v1", credentials: { apiKey: "k" }, headers: ["x"] }),
    });
    check("a non-object header map is refused", wrongShape.status === 400, `got ${wrongShape.status}`);

    const reserved = await req("/api/connections", {
      method: "POST",
      body: JSON.stringify({ provider: "custom", baseUrl: "https://hdrs.example.com/v1", credentials: { apiKey: "k" }, headers: { Authorization: "Bearer evil" } }),
    });
    check("a header lbrouter owns is refused", reserved.status === 400, `got ${reserved.status}`);

    const newline = await req("/api/connections", {
      method: "POST",
      body: JSON.stringify({ provider: "custom", baseUrl: "https://hdrs.example.com/v1", credentials: { apiKey: "k" }, headers: { "x-a": "one\r\ntwo" } }),
    });
    check("a line break in a header value is refused", newline.status === 400, `got ${newline.status}`);

    const duplicate = await req("/api/connections", {
      method: "POST",
      body: JSON.stringify({ provider: "custom", baseUrl: "https://hdrs.example.com/v1", credentials: { apiKey: "k" }, headers: { "x-dup": "a", "X-Dup": "b" } }),
    });
    check("two spellings of one header name are refused", duplicate.status === 400, `got ${duplicate.status}`);

    const fixedProvider = await req("/api/connections", {
      method: "POST",
      body: JSON.stringify({ provider: "groq", credentials: { apiKey: "k" }, headers: { "x-a": "1" } }),
    });
    check("a fixed provider refuses request headers", fixedProvider.status === 400, `got ${fixedProvider.status}`);

    const withHeaders = await (
      await req("/api/connections", {
        method: "POST",
        body: JSON.stringify({
          provider: "custom", label: "hdrs", baseUrl: "https://hdrs.example.com/v1",
          credentials: { apiKey: "k" }, headers: { "User-Agent": "codex_cli_rs/0.200.0", originator: "codex_cli_rs" },
        }),
      })
    ).json();
    check("a valid header map is stored", withHeaders.headers?.["User-Agent"] === "codex_cli_rs/0.200.0", JSON.stringify(withHeaders.headers));

    // One key's own route cannot change the endpoint's headers.
    const viaKey = await req(`/api/connections/${withHeaders.id}`, {
      method: "PATCH",
      body: JSON.stringify({ headers: { "x-other": "1" } }),
    });
    check("a single key cannot set the endpoint's headers", viaKey.status === 400, `got ${viaKey.status}`);

    /**
     * The endpoint route reaches every key on the URL. The keys are matched by
     * the URL the API stored — the root form is completed with the protocol
     * path — so the second key is created through the same route rather than by
     * hand, which would otherwise make a second endpoint of it.
     */
    const storedUrl = withHeaders.baseUrl as string;
    const again = await (
      await req("/api/connections", {
        method: "POST",
        body: JSON.stringify({ provider: "custom", label: "hdrs-second", baseUrl: storedUrl, credentials: { apiKey: "k2" } }),
      })
    ).json();
    check("the second key inherits the endpoint's headers", again.headers?.["User-Agent"] === "codex_cli_rs/0.200.0", JSON.stringify(again.headers));

    const patched = await (
      await req("/api/endpoints", {
        method: "PATCH",
        body: JSON.stringify({ baseUrl: storedUrl, headers: { "User-Agent": "codex_cli_rs/0.201.0" } }),
      })
    ).json();
    check("the endpoint route sets the headers", patched.headers?.["User-Agent"] === "codex_cli_rs/0.201.0", JSON.stringify(patched.headers));
    check(
      "and every key on it follows",
      repos.getConnectionById(withHeaders.id)?.headers["User-Agent"] === "codex_cli_rs/0.201.0" &&
        repos.getConnectionById(again.id)?.headers["User-Agent"] === "codex_cli_rs/0.201.0",
      JSON.stringify([repos.getConnectionById(withHeaders.id)?.headers, repos.getConnectionById(again.id)?.headers])
    );

    const readBack = await (await req(`/api/endpoints?baseUrl=${encodeURIComponent(storedUrl)}`)).json();
    check("the endpoint read returns them", readBack.headers?.["User-Agent"] === "codex_cli_rs/0.201.0", JSON.stringify(readBack.headers));

    const cleared = await (
      await req("/api/endpoints", {
        method: "PATCH",
        body: JSON.stringify({ baseUrl: storedUrl, headers: {} }),
      })
    ).json();
    check("an empty map clears them", Object.keys(cleared.headers ?? {}).length === 0, JSON.stringify(cleared.headers));

    repos.deleteConnection(withHeaders.id);
    repos.deleteConnection(again.id);
  }

  /**
   * ── Switching an endpoint's wire format ────────────────────────────────
   *
   * A gateway can serve Chat Completions one day and Responses the next. The
   * switch must keep what a client addresses — the prefix — and rewrite the path
   * instead of stacking one on top of the other, and every key on the endpoint
   * has to follow so one server never splits into two groups.
   */
  {
    const switchHost = "https://switch.example.com";
    const swA = repos.createConnection({
      provider: "custom", label: "switch-a", authType: "apikey",
      credentials: { apiKey: "k" }, baseUrl: `${switchHost}/v1/chat/completions`,
      endpointName: "Switch GW", modelPrefix: "switchgw",
      proxyIds: [], proxyStrategy: "none", enabled: true, cooldownUntil: null,
      lastError: null, weight: 1, priority: 0,
      models: [{ id: "m1", name: "m1" }],
    });
    const swB = repos.createConnection({
      provider: "custom", label: "switch-b", authType: "apikey",
      credentials: { apiKey: "k2" }, baseUrl: `${switchHost}/v1/chat/completions`,
      endpointName: "Switch GW", modelPrefix: "switchgw",
      proxyIds: [], proxyStrategy: "none", enabled: true, cooldownUntil: null,
      lastError: null, weight: 1, priority: 0,
      models: [{ id: "m1", name: "m1" }],
    });

    const readFormat = await (await req(`/api/endpoints?baseUrl=${encodeURIComponent(`${switchHost}/v1/chat/completions`)}`)).json();
    check("an endpoint reports its format", readFormat.format === "openai", String(readFormat.format));

    const switched = await (
      await req("/api/endpoints", {
        method: "PATCH",
        body: JSON.stringify({ baseUrl: `${switchHost}/v1/chat/completions`, format: "openai-responses" }),
      })
    ).json();
    check("switching to Responses succeeds", switched.provider === "custom-responses", String(switched.provider));
    check(
      "...and rewrites the path instead of appending to it",
      switched.baseUrl === `${switchHost}/v1/responses`,
      String(switched.baseUrl)
    );
    check("...keeping the endpoint's prefix", switched.modelPrefixInUse === "switchgw", String(switched.modelPrefixInUse));
    check(
      "...and moving every key on it",
      repos.getAllConnections().filter((c) => c.label.startsWith("switch-")).every((c) =>
        c.provider === "custom-responses" && c.baseUrl === `${switchHost}/v1/responses`
      )
    );

    // Switching the format without resending the URL still re-completes it.
    const viaFormatOnly = await (
      await req("/api/endpoints", {
        method: "PATCH",
        body: JSON.stringify({ baseUrl: `${switchHost}/v1/responses`, format: "claude" }),
      })
    ).json();
    check("switching again without a URL re-completes its path", viaFormatOnly.baseUrl === `${switchHost}/v1/messages`, String(viaFormatOnly.baseUrl));
    check("...and moves the provider again", viaFormatOnly.provider === "custom-anthropic", String(viaFormatOnly.provider));

    const badFormat = await req("/api/endpoints", {
      method: "PATCH",
      body: JSON.stringify({ baseUrl: `${switchHost}/v1/messages`, format: "not-a-format" }),
    });
    check("an unknown format is refused", badFormat.status === 400, `got ${badFormat.status}`);

    /**
     * The switch must not let two endpoints answer to one prefix.
     *
     * A prefix is unique across every endpoint; the switch moves the provider,
     * not the address. If another compatible endpoint already uses this one, the
     * change is refused rather than leaving two servers on the same model ids.
     */
    const squatter = repos.createConnection({
      provider: "custom-anthropic", label: "switch-squatter", authType: "apikey",
      credentials: { apiKey: "k3" }, baseUrl: "https://other.example.com/v1/messages",
      endpointName: "Other GW", modelPrefix: "switchgw",
      proxyIds: [], proxyStrategy: "none", enabled: true, cooldownUntil: null,
      lastError: null, weight: 1, priority: 0, models: [],
    });
    const clash = await req("/api/endpoints", {
      method: "PATCH",
      body: JSON.stringify({ baseUrl: `${switchHost}/v1/messages`, format: "openai" }),
    });
    check("a switch that would collide on the prefix is refused", clash.status === 400, `got ${clash.status}`);
    check(
      "...and the endpoint stays on its old format",
      repos.getConnectionById(swA.id)?.provider === "custom-anthropic",
      String(repos.getConnectionById(swA.id)?.provider)
    );
    repos.deleteConnection(squatter.id);

    for (const c of [swA, swB]) repos.deleteConnection(c.id);
  }

  for (const c of [alpha, beta, alphaSecond, chosen, repeated]) repos.deleteConnection(c.id);
}

// ────────────────────────────────────────────────────────────────────────────────
// 3. A connection's model list can be pruned and probed, not just replaced
// ────────────────────────────────────────────────────────────────────────────────

const mconn = repos.createConnection({
  provider: "custom",
  label: "admin-model-test",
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
  models: [
    { id: "m-a", name: "Model A" },
    { id: "m-b", name: "Model B" },
  ],
});

// Switching one model off must not disturb the others, and the combo picker
// must stop offering it — a disabled model is not going to be routed to.
{
  const res = await req(`/api/connections/${mconn.id}/models`, {
    method: "PATCH",
    body: JSON.stringify({ model: "m-a", enabled: false }),
  });
  const patch = await res.json();
  check("one model can be disabled without touching the rest", res.status === 200 && patch.models?.find((m: any) => m.id === "m-a")?.enabled === false, `got ${res.status}`);
  check("the other model keeps its state", patch.models?.find((m: any) => m.id === "m-b")?.enabled === undefined);

  const groups = await (await req("/api/combos/available-models")).json();
  const group = groups.find((g: any) => g.connectionId === mconn.id);
  check("a disabled model leaves the combo picker", group?.models?.some((m: any) => m.id === "m-a") === false, JSON.stringify(group?.models?.map((m: any) => m.id)));
  check("an enabled model stays in the combo picker", group?.models?.some((m: any) => m.id === "m-b") === true);
}

// Testing a single model stores the verdict on it, so the dashboard can show
// which ids actually work instead of just whether the key is accepted.
{
  const res = await req(`/api/connections/${mconn.id}/models/test`, {
    method: "POST",
    body: JSON.stringify({ model: "m-b" }),
  });
  const result = await res.json();
  // 127.0.0.1:1 refuses the connection, so this has to fall through to the
  // failure path — what matters is that the verdict is recorded, not that it is
  // green. The endpoint must never throw on an unreachable test target.
  check("a per-model test answers ok=false instead of erroring", res.status === 200 && result.success === false && result.lastTest?.ok === false, `got ${res.status}`);
  check("the test notes why it failed", typeof result.lastTest?.error === "string" && result.lastTest.error.length > 0, String(result.lastTest?.error));

  const after = repos.getConnectionById(mconn.id);
  const mB = after?.models?.find((m: any) => m.id === "m-b");
  const mA = after?.models?.find((m: any) => m.id === "m-a");
  check("the verdict is persisted on the model", mB?.lastTest?.ok === false && typeof mB?.lastTest?.error === "string", JSON.stringify(mB?.lastTest));
  check("the disabled model keeps its off state through a test of another model", mA?.enabled === false);
}

// A manual list replacement is a merge, not a wipe: the survivors keep their
// on/off state and test verdicts, only the membership is what the user typed.
{
  const res = await req(`/api/connections/${mconn.id}/models`, {
    method: "PUT",
    body: JSON.stringify({ models: ["m-a", "m-b"] }),
  });
  const bodies = await res.json();
  const merged = res.status === 200 ? bodies.models : null;
  check("manual list replacement is a 200", res.status === 200, `got ${res.status}`);
  check("the survivors keep their flags and verdicts",
    merged?.find((m: any) => m.id === "m-a")?.enabled === false &&
      merged?.find((m: any) => m.id === "m-b")?.lastTest?.ok === false,
    JSON.stringify(merged));
}

repos.deleteConnection(mconn.id);

// ────────────────────────────────────────────────────────────────────────────────
// 4. Settings are validated, not written through blind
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
const bodyless = await bodylessKey.json();
const bodylessId = bodyless.apiKey.id;
const rotateResponse = await req(`/api/keys/${bodylessId}/rotate`, { method: "POST" });
check("POST /keys/:id/rotate returns a replacement", rotateResponse.status === 200, `got ${rotateResponse.status}`);
const rotated = await rotateResponse.json();
check("a rotated key is revealed once without its hash", typeof rotated.key === "string" && !("keyHash" in rotated.apiKey));
check("rotating immediately invalidates the old key", repos.validateApiKey(bodyless.key) === null);
check("the replacement key is accepted", repos.validateApiKey(rotated.key)?.apiKey.id === bodylessId);

// ────────────────────────────────────────────────────────────────────────────────
// 4b. API key policy round-trips through the admin surface
// ────────────────────────────────────────────────────────────────────────────────
// The dashboard sends expiry/scope/limits on create and edit; the row it gets
// back must carry them (and never the hash), and a later edit must be able to
// clear each one.

const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
const policyCreate = await req("/api/keys", {
  method: "POST",
  body: JSON.stringify({
    label: "admin-policy",
    expiresAt: future,
    allowedModels: ["custom/admin-test-model"],
    allowedCombos: ["daily"],
    requestLimit: 5,
    tokenLimit: 1000,
  }),
});
check("POST /api/keys accepts a policy", policyCreate.status === 201, `got ${policyCreate.status}`);
const policyKey = await policyCreate.json();
check("the created key echoes its expiry", policyKey.apiKey.expiresAt === future);
check("the created key echoes its model scope", JSON.stringify(policyKey.apiKey.allowedModels) === '["custom/admin-test-model"]');
check("the created key echoes its combo scope", JSON.stringify(policyKey.apiKey.allowedCombos) === '["daily"]');
check("the created key echoes its limits", policyKey.apiKey.requestLimit === 5 && policyKey.apiKey.tokenLimit === 1000);
check("the created key never leaks its hash", !("keyHash" in policyKey.apiKey));

// A PATCH clears every policy field the dashboard's edit form can clear.
const policyPatch = await req(`/api/keys/${policyKey.apiKey.id}`, {
  method: "PATCH",
  body: JSON.stringify({
    expiresAt: null,
    allowedModels: [],
    allowedCombos: [],
    requestLimit: null,
    tokenLimit: null,
  }),
});
check("PATCH /api/keys clears a policy", policyPatch.status === 200, `got ${policyPatch.status}`);
const patched = await policyPatch.json();
check("the cleared key has no expiry", patched.expiresAt === null);
check("the cleared key has no scope", patched.allowedModels.length === 0 && patched.allowedCombos.length === 0);
check("the cleared key has no limits", patched.requestLimit === null && patched.tokenLimit === null);
repos.deleteApiKey(policyKey.apiKey.id);

// ── an OAuth connection reports the account it is signed in as ──────────────
// The dashboard groups by provider and shows this line to tell several logins
// of one provider apart. It is read from the id_token's unverified claims.
const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
const payload = Buffer.from(JSON.stringify({ email: "person@example.com" })).toString("base64url");
const fakeIdToken = `${header}.${payload}.`;
const oauthConn = repos.createConnection({
  provider: "geminicli",
  label: "admin-oauth-conn",
  authType: "oauth",
  credentials: { accessToken: "tok", idToken: fakeIdToken },
  baseUrl: "",
  proxyIds: [],
  proxyStrategy: "none",
  enabled: true,
  cooldownUntil: null,
  lastError: null,
  weight: 1,
  priority: 0,
  models: [],
});
const withOauth = await (await req("/api/connections")).json();
const oauthShown = withOauth.find((x: any) => x.id === oauthConn.id);
check("an oauth connection reports its account", oauthShown?.account === "person@example.com", String(oauthShown?.account));
check("an oauth connection still hides its credentials", oauthShown && !("credentials" in oauthShown));
repos.deleteConnection(oauthConn.id);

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
    apiKeyId: null,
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

// ── Client IP on usage rows + the shared-IP grouping ────────────────────────
// The Usage tab shows the IP each request came from and which addresses more
// than one account used — the "are these two accounts one machine" check.
{
  const userRepos = await import("../src/store/userRepos.js");
  const alice = userRepos.createUser({ email: "ip-alice@example.com", displayName: "IP Alice", emailVerified: true });
  const bob = userRepos.createUser({ email: "ip-bob@example.com", displayName: "IP Bob", emailVerified: true });
  const aliceKey = repos.createApiKey("alice-ip", { userId: alice.id }).apiKey;
  const bobKey = repos.createApiKey("bob-ip", { userId: bob.id }).apiKey;
  const row = (apiKeyId: string, clientIp: string | null) => ({
    ts: new Date().toISOString(), combo: null, model: "ip-test", provider: "custom",
    connectionId: conn.id, proxyId: null, apiKeyId, status: 200, latencyMs: 10,
    promptTokens: 10, completionTokens: 5, clientIp,
  });
  repos.logUsage(row(aliceKey.id, "203.0.113.7"));
  repos.logUsage(row(bobKey.id, "203.0.113.7"));
  repos.logUsage(row(bobKey.id, "198.51.100.9"));
  repos.logUsage(row(bobKey.id, null as any));

  const rows = await (await req("/api/usage?limit=10")).json();
  const withIp = rows.find((r: any) => r.model === "ip-test" && r.clientIp === "203.0.113.7");
  check("a usage row carries the client IP", Boolean(withIp), JSON.stringify(rows.find((r: any) => r.model === "ip-test")));
  check(
    "a row written with no IP keeps null rather than a made-up value",
    rows.some((r: any) => r.model === "ip-test" && r.clientIp === null)
  );

  const summary = await (await req("/api/usage/summary?hours=24")).json();
  const shared = (summary.sharedIps || []).find((s: any) => s.ip === "203.0.113.7");
  check("summary flags an IP two accounts used", shared?.accounts === 2, JSON.stringify(summary.sharedIps));
  check(
    "an IP only one account used is not listed",
    !(summary.sharedIps || []).some((s: any) => s.ip === "198.51.100.9")
  );

  // Drill-down: the accounts behind a shared IP, so the operator sees *who*.
  const drill = await (await req("/api/usage/ip/203.0.113.7?hours=24")).json();
  const ids = (drill.accounts || []).map((a: any) => a.userId).sort();
  check("the IP drill-down lists both accounts", ids.length === 2, JSON.stringify(ids));
  check("...naming each account's email", drill.accounts.every((a: any) => a.email), JSON.stringify(drill.accounts));
  check("...with the owner's disabled state", drill.accounts.every((a: any) => typeof a.disabled === "boolean"));
  const emptyDrill = await (await req("/api/usage/ip/198.51.100.9?hours=24")).json();
  check("an unshared IP drills down to its single account", emptyDrill.accounts.length === 1, JSON.stringify(emptyDrill.accounts));

  for (const k of [aliceKey, bobKey]) repos.deleteApiKey(k.id);
}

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
  apiKeyId: null,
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

// Each key names its owner: an operator key has none, a portal user's key
// carries that account's email so the list says who created it.
check(
  "an operator key reports no owner",
  keys.find((k: any) => k.id === key.apiKey.id)?.ownerEmail === null
);
{
  const userRepos = await import("../src/store/userRepos.js");
  const owner = userRepos.createUser({ email: "keyowner@example.com", displayName: "Key Owner", emailVerified: true });
  const ownedKey = repos.createApiKey("owned-by-user", { userId: owner.id });
  const listed = await (await req("/api/keys")).json();
  const found = listed.find((k: any) => k.id === ownedKey.apiKey.id);
  check("a user's key reports that user's email", found?.ownerEmail === "keyowner@example.com", String(found?.ownerEmail));
  check("...and their display name", found?.ownerName === "Key Owner", String(found?.ownerName));
  repos.deleteApiKey(ownedKey.apiKey.id);
}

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

// A colon is allowed in a combo name (e.g. "model:free"): it is a plain part of
// the id, and the only special colon is a leading "combo:" routing prefix.
const colonCombo = await req("/api/combos", {
  method: "POST",
  body: JSON.stringify({ name: "colon:free", strategy: "fallback", models: ["custom/x"] }),
});
check("a colon is allowed in a combo name", colonCombo.status === 201, `got ${colonCombo.status}`);
check("...and it is stored under that exact name", repos.getComboByName("colon:free") !== null);
if (colonCombo.status === 201) await req("/api/combos/colon%3Afree", { method: "DELETE" });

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

/**
 * Editing a combo must clear any remembered "out of pass" demotion for it, so
 * the order the operator just saved is the order it runs in — otherwise a member
 * demoted before the edit keeps hiding the new order until the window lapses.
 */
{
  const mem = await import("../src/strategies/comboMemory.js");
  mem.resetExhausted();
  const conn = repos.createConnection({
    provider: "groq", label: "mem-c", authType: "apikey", credentials: { apiKey: "k" },
    priority: 0, models: [{ id: "m1", name: "M1" }],
  });
  const target = { provider: "groq", model: "m1", connection: conn, proxy: null };

  // Two members; mark the first out of pass within the edited combo.
  await req("/api/combos", { method: "POST", body: JSON.stringify({ name: "mem-combo", strategy: "fallback", models: ["custom/m1", "custom/m2"] }) });
  mem.rememberExhausted("mem-combo", target);
  const other = { ...target, connection: repos.createConnection({ provider: "groq", label: "mem-c2", authType: "apikey", credentials: { apiKey: "k2" }, priority: 1, models: [{ id: "m2", name: "M2" }] }) };
  mem.rememberExhausted("mem-combo", other);
  check("both members demoted before the edit", mem.demoteExhausted([target, other], "mem-combo", 60_000).length === 2);

  const patched = await req("/api/combos/mem-combo", { method: "PATCH", body: JSON.stringify({ models: ["custom/m2", "custom/m1"] }) });
  check("editing the combo succeeds", patched.status === 200, `got ${patched.status}`);
  check(
    "the edit clears the remembered demotion, so the saved order stands",
    mem.demoteExhausted([other, target], "mem-combo", 60_000)[0] === other,
    "first target is not the one the operator put first"
  );

  repos.deleteConnection(conn.id);
  repos.deleteConnection(other.connection.id);
  await req("/api/combos/mem-combo", { method: "DELETE" });
  mem.resetExhausted();
}

// ────────────────────────────────────────────────────────────────────────────────
// Live traffic — the Usage tab's animation feed
// ────────────────────────────────────────────────────────────────────────────────

{
  const liveStore = await import("../src/store/liveTraffic.js");
  liveStore.resetLiveTraffic();

  const first = await (await req("/api/usage/live")).json();
  check("live traffic is empty before any request", Array.isArray(first?.events) && first.inFlight === 0);
  const baselineCursor = first.cursor;

  // An in-flight request appears at once, then settles with its outcome.
  const seq = liveStore.beginLiveRequest({ provider: "openai", model: "gpt-x", combo: "@demo" });
  const during = await (await req("/api/usage/live")).json();
  check("an open request shows up as in flight", during.inFlight === 1);
  const openEv = during.events.find((e: any) => e.inFlight);
  check("...with its provider and model", openEv?.provider === "openai" && openEv?.model === "gpt-x");
  check("...and its combo", openEv?.combo === "@demo");

  liveStore.finishLiveRequest(seq, { status: 200, latencyMs: 123, tokens: 456 });
  const after = await (await req(`/api/usage/live?since=${baselineCursor}`)).json();
  const settled = after.events.find((e: any) => e.seq === seq);
  check("the settled request is no longer in flight", settled?.inFlight === false);
  check("...with its status and latency", settled?.status === 200 && settled?.latencyMs === 123);
  check("...and its tokens", settled?.tokens === 456);
  check("in-flight count drops once it settles", after.inFlight === 0);
  check("recent rate counts the settled request", after.recentRate >= 1);

  // The cursor lets a poller ask only for what it has not drawn yet.
  const cursorNow = after.cursor;
  liveStore.recordLiveEvent({ provider: "anthropic", model: "claude-x", status: 500, latencyMs: 80 });
  const incremental = await (await req(`/api/usage/live?since=${cursorNow}`)).json();
  check("since returns only newer events", incremental.events.length === 1 && incremental.events[0].provider === "anthropic");
  check("a failed request is still a recorded event", incremental.events[0].status === 500);

  // A bad `since` does not crash — it falls back to the whole ring.
  const bad = await req("/api/usage/live?since=not-a-number");
  const badBody = await bad.json();
  check("a non-numeric since is tolerated", bad.status === 200 && Array.isArray(badBody.events));

  liveStore.resetLiveTraffic();
}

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
