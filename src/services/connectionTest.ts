import type { Connection, ModelInfo } from "../types.js";
import { getRegistryEntry, PROVIDERS } from "../providers/index.js";
import { getExecutor } from "../executors/index.js";
import { resolveProxyConfig } from "../net/resolveProxy.js";
import { proxyFetch } from "../net/proxyFetch.js";
import { ensureFreshConnection } from "../oauth/refresh.js";
import { updateConnection, recordConnectionProbe, getConnectionById } from "../store/repos.js";
import { enabledModels, mergeScannedModels } from "./models.js";
import { translateRequest } from "../translate/index.js";
import { isCloudflareAiUrl, withoutCloudflareAccount } from "../net/cloudflare.js";
import { fetchCloudflareCatalog } from "./cloudflareCatalog.js";

export interface TestResult {
  success: boolean;
  latencyMs: number;
  status: number;
  model?: string;
  error?: string;
  /** Short hint on how to fix the failure, when it is a recognisable one. */
  hint?: string;
  /**
   * Set when the first model failed in a way that suggested a stale list, so the
   * catalogue was refreshed and a second model tried. The dashboard says so rather
   * than silently reporting a different model than the one the user was looking at.
   */
  rescanned?: boolean;
}

function hintFor(status: number, error: string, note?: string): string | undefined {
  /**
   * A provider that names the fix in its own error body beats any generic guess.
   *
   * ModelScope answers `401 Please bind your Alibaba Cloud account before use.`
   * on a *valid* key whose account is unlinked — and it arrives this way whether
   * the provider was added by name or as a generic OpenAI-compatible endpoint,
   * so the registry `note` cannot be relied on to cover it. Repeating the
   * provider's own sentence is the one hint that is never wrong here.
   */
  if (/(bind|associate|link) your .*account|account before use/i.test(error)) {
    return error.trim();
  }
  /**
   * A gateway that admits only named coding clients, refusing an anonymous caller.
   *
   * These relays (sub2api and its forks are the common ones) gate on the
   * `User-Agent` a client presents, so undici's default `node` reads as
   * "script / SDK" and is rejected — with a body that names the clients it
   * wants and says nothing about which header carried the verdict. The fix is a
   * configuration, not a different key, and it lives in the endpoint's own
   * headers; pointing at it is the whole value of this hint.
   *
   * Verified against a live sub2api relay: the `User-Agent` alone is not enough.
   * It also requires *any* header whose name starts with `x-codex-` (the engine
   * fingerprint sub2api's default policy demands), and the browser-ish ones such
   * as `x-codex-window-id` are what a real Codex client sends. Both halves are
   * spelled out because a hint that omits the second one sends the operator
   * straight back to a second 403.
   *
   * Matched in both languages because the marketplace forks localise the copy.
   */
  if (/(coding client|编程客户端|third-party chat client|official clients only|only allows? .*official clients)/i.test(error)) {
    return (
      "This relay only serves callers it recognises as a coding client (Codex, Claude Code, and similar). " +
      "It needs two headers in the endpoint's Edit endpoint → Request headers: a client identity — " +
      "`User-Agent: codex_cli_rs/0.200.0` (or `originator: codex_cli_rs`) — and an engine fingerprint, " +
      "any header whose name starts with `x-codex-`, such as `x-codex-window-id: <a uuid>`. " +
      "Add both, then test again."
    );
  }
  if (status === 401 || status === 403) {
    // A provider with a documented access caveat explains itself here: "re-check
    // the API key" is useless advice when the credentials are fine and the
    // provider simply will not serve this kind of client.
    if (note) return note;
    return "The credentials were rejected. Re-check the API key, or sign in again for OAuth connections.";
  }
  if (status === 404) {
    return "The endpoint or model was not found. Try refreshing the model list and pick a model this account can access.";
  }
  if (status === 429) {
    return "Rate limited or out of quota. The key works but the account has no capacity right now.";
  }
  if (status === 402) {
    return "The provider reports no credit/billing on this account. If it is a subscription rather than pay-per-token, this is usually a model the plan does not cover — rescan the models and test one from the scanned list.";
  }
  /**
   * A 400 here is a rejected *request*, and on the CLI-impersonating providers it
   * is nearly always the model id: a stored list can outlive the catalogue it came
   * from, and the ChatGPT Codex backend serves ids that look nothing like OpenAI's
   * public ones. Worth separating from a rejected parameter, which is a bug in
   * brouter's translation rather than anything the user can fix.
   */
  if (status === 400) {
    if (/model/i.test(error) && /not supported|not found|does not exist|invalid/i.test(error)) {
      return "The provider rejected this model id. Rescan the models and pick one from the scanned list.";
    }
    return undefined;
  }
  /**
   * A 503 is the provider's own capacity, not the account's, and it is routinely
   * per model rather than global: Code Assist answers `No capacity available for
   * model gemini-2.5-pro` indefinitely while every other model on the same
   * connection replies in under a second. Without this, the connection looks
   * broken and the fix — pick another model — is nowhere in sight.
   */
  if (status === 503) {
    return /no capacity|capacity available|overloaded|unavailable/i.test(error)
      ? "The provider has no capacity for this model. The connection is fine — try another model, or test again later."
      : "The provider is temporarily unavailable. Test again in a minute.";
  }
  /**
   * A failed auth pre-flight (Copilot's token exchange) never reaches the
   * provider, so it arrives here as status 0 and would otherwise collect the
   * "check your network" hint below — which sends the user looking in entirely
   * the wrong place for what is an account problem.
   */
  if (/token exchange failed/i.test(error)) {
    return /subscription/i.test(error)
      ? "GitHub minted no Copilot token for this account. Check that it has an active Copilot subscription."
      : "GitHub rejected the stored sign-in. Sign in again for this connection.";
  }
  /**
   * Gemini CLI's project lookup is the same class of failure: it resolves the
   * account's Code Assist project before a model is contacted, so it also
   * arrives as status 0 and would otherwise be blamed on the network.
   */
  if (/code assist/i.test(error)) {
    return /HTTP 401/.test(error)
      ? "The Google sign-in for this connection has expired. Sign in again."
      : "Gemini Code Assist rejected this account before any model was contacted — an account or project problem rather than a network one.";
  }
  if (status === 0 && /timeout|timed out/i.test(error)) {
    return "The request timed out. If you are behind a proxy, test the proxy separately.";
  }
  if (status === 0) {
    return "Could not reach the provider. Check your network, or the proxy assigned to this connection.";
  }
  return undefined;
}

/**
 * Whether a failure is plausibly the model id rather than the account.
 *
 * This is worth telling apart because a stored model list outlives the catalogue
 * it was scanned from, and the CLI-impersonating providers move theirs: a Grok
 * connection curated before the ids were corrected still holds console ids the CLI
 * proxy has never served, and the failure it produces —  `402 personal-team-
 * blocked:spending-limit`, or a 404 — describes an empty wallet or a broken
 * endpoint. Neither is true, and neither points at the fix.
 */
function looksLikeWrongModel(status: number, error: string): boolean {
  if (status === 404) return true;
  if (status === 400) {
    return /model/i.test(error) && /not supported|not found|does not exist|invalid|unknown/i.test(error);
  }
  /**
   * A 402 on a pay-per-token key really is billing, but on a subscription it is an
   * id the plan does not cover falling through to console credit the account has
   * none of. Both look identical from here, so it is worth one extra request to
   * find out — and only when a scan turned up a model that was not tried.
   */
  if (status === 402) return /credit|subscription|spending.?limit|free.?usage/i.test(error);
  return false;
}

/**
 * Send a minimal chat completion to verify the connection really works.
 * Uses the same executor/translation/proxy path as production traffic, so a pass
 * here means real requests will work too.
 */
export async function testConnection(
  connection: Connection,
  modelOverride?: string
): Promise<TestResult> {
  const entry = getRegistryEntry(connection.provider);
  if (!entry) {
    return { success: false, latencyMs: 0, status: 0, error: "Provider not in registry" };
  }

  if (!connection.credentials || Object.keys(connection.credentials).length === 0) {
    return {
      success: false,
      latencyMs: 0,
      status: 0,
      error: "No usable credentials stored",
      hint: "Re-enter the API key or sign in again — the stored value could not be read.",
    };
  }

  let model: string | undefined =
    modelOverride || pickTestModel(connection.models) || pickTestModel(entry.models);

  // A self-hosted server has no curated list, so there is nothing to test with
  // until its models are known. Scan once rather than making the user run the
  // scan and the test in the right order by hand.
  if (!model) {
    const discovered = await discoverModels(connection).catch(() => null);
    model = pickTestModel(discovered?.models ?? []);
    if (model && discovered) {
      updateConnection(connection.id, {
        models: mergeScannedModels(discovered.models, connection.models),
      });
    }
  }
  if (!model) {
    return {
      success: false,
      latencyMs: 0,
      status: 0,
      error: "No model available to test with",
      hint: "Add a model to this connection first (scan or enter one manually).",
    };
  }

  let result = await attempt(connection, model, entry.note);

  /**
   * One recovery pass, when the verdict was about the model rather than the
   * account: refresh the catalogue and test again with something the provider says
   * it serves today. Skipped when the caller named a model, because then the
   * verdict on *that* model is the whole answer being asked for.
   *
   * This is the difference between a connection that reports itself broken until
   * someone happens to press "scan", and one that fixes itself the first time it
   * is tested — the failure it recovers from is a list that went stale, which is
   * not something the user did wrong or can be expected to diagnose.
   */
  if (!result.success && !modelOverride && looksLikeWrongModel(result.status, result.error ?? "")) {
    const rescanned = await rescan(connection, model);
    if (rescanned) result = { ...(await attempt(connection, rescanned, entry.note)), rescanned: true };
  }

  updateConnection(connection.id,
    result.success
      ? { lastError: null, cooldownUntil: null }
      : { lastError: result.error ?? null }
  );
  recordConnectionProbe(connection.id, result.success);

  return result;
}

/**
 * Refresh the stored catalogue and name a model worth trying that is not `tried`.
 *
 * Returns undefined when the scan changed nothing useful — an unreachable
 * catalogue, or one that only confirms the model that just failed. Only a scan the
 * provider genuinely answered is written back (`source === "provider"`), so a
 * failed scan cannot overwrite a list with the registry's curated one.
 */
async function rescan(connection: Connection, tried: string): Promise<string | undefined> {
  const discovered = await discoverModels(connection).catch(() => null);
  if (!discovered || discovered.source !== "provider") return undefined;

  // Re-read rather than merging onto the snapshot this call started with: the
  // first-scan branch above may already have written models, and a token refresh
  // during the probe writes credentials.
  const current = getConnectionById(connection.id) ?? connection;
  const models = mergeScannedModels(discovered.models, current.models);
  updateConnection(connection.id, { models });

  return pickTestModel(models.filter((m) => m.id !== tried));
}

/** One probe, with no verdict written to the store. */
async function attempt(
  connection: Connection,
  model: string,
  note: string | undefined
): Promise<TestResult> {
  const startTime = Date.now();

  try {
    const fresh = await ensureFreshConnection(connection);
    const executor = getExecutor(connection.provider);
    const proxyConfig = resolveProxyConfig(fresh);

    /**
     * The probe goes through the same translation as real traffic.
     *
     * Handing the executor an OpenAI-shaped `{messages}` body directly only works
     * for providers that happen to speak OpenAI. A `gemini` provider validates
     * against a protobuf schema and answers `Unknown name "messages"`, and
     * `openai-responses` wants `input` — so a test could fail on a connection that
     * serves real requests perfectly, which is worse than not testing at all.
     *
     * No token cap on purpose: `max_tokens` is model-specific, and one model's
     * "unsupported parameter" is the exact case a test exists to surface. The body
     * is one short prompt ("Say OK"), so nothing here risks a runaway reply.
     */
    const probe = translateRequest(
      { model, messages: [{ role: "user", content: "Say OK" }], stream: false },
      "openai",
      executor.formatFor(model)
    );

    /**
     * The endpoint's own headers, exactly as routing sends them.
     *
     * A server that gates on the caller's identity refuses an anonymous probe
     * just as it refuses an anonymous turn — and a test that omits the headers
     * real traffic carries would report a working connection as broken, or worse,
     * hide a genuine failure. Whatever `executeFallback` sends, this sends.
     */
    let response = await executor.execute(
      model,
      probe,
      fresh.credentials,
      proxyConfig,
      fresh.baseUrl,
      fresh.headers
    );

    // A few OpenAI-compatible providers (including TheHive's DeepSeek models)
    // reject non-streaming probes even though they otherwise speak Chat
    // Completions. Retry that specific response with streaming enabled while
    // preserving the normal non-streaming probe for other providers.
    let probeError: string | undefined;
    if (!response.ok) {
      probeError = await executor.parseError(response);
      if (/stream\s+must\s+be\s+true/i.test(probeError)) {
        const streamingProbe = translateRequest(
          { model, messages: [{ role: "user", content: "Say OK" }], stream: true },
          "openai",
          executor.formatFor(model)
        );
        response = await executor.execute(
          model,
          streamingProbe,
          fresh.credentials,
          proxyConfig,
          fresh.baseUrl,
          fresh.headers
        );
        probeError = undefined;
      }
    }

    const latencyMs = Date.now() - startTime;

    if (response.ok) {
      // Consume the body so the socket is released.
      await response.text().catch(() => "");
      return { success: true, latencyMs, status: response.status, model };
    }

    const error = (probeError ?? (await executor.parseError(response))).slice(0, 400);
    return {
      success: false,
      latencyMs,
      status: response.status,
      model,
      error,
      hint: hintFor(response.status, error, note),
    };
  } catch (error: any) {
    const latencyMs = Date.now() - startTime;
    const message =
      error?.name === "TimeoutError" ? "Request timed out" : error.message || String(error);
    return {
      success: false,
      latencyMs,
      status: 0,
      model,
      error: message,
      hint: hintFor(0, message, note),
    };
  }
}

/**
 * Choose a model to send the test message to.
 *
 * A discovered catalogue is alphabetical, so the first entry is often an
 * embedding or rerank model that rejects a chat request — the connection then
 * looks broken when the credentials are fine. Prefer anything chat-capable and
 * only fall back to the first entry when nothing looks like a chat model.
 */
const NON_CHAT = /(^|[-_/])(embed|embedding|bge|gte|e5|rerank|reranker|moderation|whisper|tts|dall-e|stable-diffusion|clip|vision-encoder)([-_/]|$)/i;

function pickTestModel(models: ModelInfo[]): string | undefined {
  // A model the user switched off must not be the one the test speaks for: it is
  // not going to carry traffic, so its verdict says nothing about the connection.
  const usable = enabledModels(models ?? []);
  if (usable.length === 0) return undefined;
  const chat = usable.find((m) => !NON_CHAT.test(m.id));
  return (chat ?? usable[0]).id;
}

/**
 * Work out where to ask for the model list.
 *
 * A connection with a custom endpoint must be scanned at *its* host, not the
 * registry's, so derive the models URL from the override. Falls back to the
 * registry URL when there is no override.
 */
function resolveModelsUrl(connection: Connection, registryUrl?: string): string | undefined {
  const override = connection.baseUrl?.trim();
  if (!override) return registryUrl;

  try {
    const url = new URL(override);

    /**
     * A registry URL ending in `:someMethod` is an RPC on the base, not a
     * `/models` collection — Code Assist's catalogue is `…/v1internal:
     * fetchAvailableModels`. Appending `/models` to an override of that shape
     * would produce a 404 and a scan that silently fell back to the curated list,
     * so the registry URL's own shape decides how the override is rewritten.
     */
    const method = registryUrl?.match(/:([A-Za-z]\w*)$/)?.[1];
    if (method) {
      url.pathname = url.pathname.replace(/:[A-Za-z]\w*$/, "").replace(/\/$/, "") + `:${method}`;
      url.search = "";
      return url.toString();
    }

    /**
     * Cloudflare Workers AI has no `/models`: its catalogue is
     * `/ai/models/search`, and the OpenAI-shaped `/ai/v1/models` beside the
     * chat endpoint answers `405 GET not supported for requested URI`.
     *
     * A Cloudflare key can be added as a plain OpenAI-compatible endpoint (the
     * chat URL is OpenAI-shaped, so nothing forces the dedicated provider), and
     * those connections must still scan. Detected from the path rather than the
     * provider id so it also fixes connections created before the provider
     * existed.
     */
    if (/\/accounts\/[^/]+\/ai\/v1\//.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/ai\/v1\/.*$/, "/ai/models/search");
      url.search = "";
      return url.toString();
    }

    // ".../v1/chat/completions", ".../v1/messages" or ".../v1/responses" →
    // ".../v1/models"; anything else just gets "/models" appended to the path
    // it already has — the Anthropic-compatible endpoint form.
    url.pathname = url.pathname
      .replace(/\/(?:chat\/completions|messages|responses)\/?$/, "")
      .replace(/\/$/, "") + "/models";
    url.search = "";
    return url.toString();
  } catch {
    return registryUrl;
  }
}

/**
 * Ask the provider which models this account can use.
 * Falls back to the registry's curated list when the provider exposes no
 * discovery endpoint (or the call fails), so the UI always has something.
 */
export async function discoverModels(
  connection: Connection
): Promise<{ models: ModelInfo[]; source: "provider" | "registry"; error?: string }> {
  const entry = getRegistryEntry(connection.provider);
  if (!entry) throw new Error("Provider not in registry");

  const transport = PROVIDERS[connection.provider];
  const modelsUrl = resolveModelsUrl(connection, transport?.modelsUrl);

  if (!modelsUrl) {
    return { models: entry.models, source: "registry" };
  }

  try {
    const fresh = await ensureFreshConnection(connection);
    const executor = getExecutor(connection.provider);
    const proxyConfig = resolveProxyConfig(fresh);
    // Copilot's catalogue needs the exchanged token too, not the GitHub one, and
    // Code Assist's needs the resolved project id.
    const credentials = await executor.prepareCredentials(fresh.credentials, proxyConfig);

    /**
     * A provider whose catalogue a GET cannot reach answers for itself.
     *
     * Only Code Assist does: its list is a POST that names a Cloud project and
     * comes back keyed by id. `null` means the generic GET below is right, which
     * is every other provider.
     */
    const own = await executor.fetchModels(credentials, proxyConfig, modelsUrl);
    if (own) {
      return own.length > 0
        ? { models: own, source: "provider" }
        : { models: entry.models, source: "registry", error: "Provider returned no models" };
    }

    /**
     * A Cloudflare key added as a plain OpenAI-compatible connection takes its
     * own path: the account id lives in the URL, only the token is the
     * credential, and the catalogue needs `name` rather than the UUID `id` plus
     * a text-generation filter. Reusing `fetchCloudflareCatalog` keeps this in
     * step with the dedicated provider instead of maintaining the same rules
     * twice.
     */
    if (isCloudflareAiUrl(modelsUrl)) {
      const token = withoutCloudflareAccount(credentials);
      const catalog = await fetchCloudflareCatalog(
        { token: (token.accessToken || token.apiKey) as string, url: modelsUrl },
        proxyConfig
      );
      return catalog.length > 0
        ? { models: catalog, source: "provider" }
        : { models: entry.models, source: "registry", error: "Provider returned no models" };
    }

    const headers = executor.buildHeaders(credentials, false);
    delete headers["Content-Type"];
    /**
     * The endpoint's own headers go on the scan too.
     *
     * A relay that only answers a recognised coding client gates its `/models`
     * the same way it gates a chat turn, so an unidentified scan reads as an
     * empty catalogue — and the dashboard then offers the registry's placeholder
     * list instead of what the account can actually use, with an error that
     * describes the catalogue rather than the gate.
     */
    Object.assign(headers, connection.headers);

    const response = await proxyFetch(
      modelsUrl,
      { method: "GET", headers, signal: AbortSignal.timeout(30_000) },
      proxyConfig
    );

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        models: entry.models,
        source: "registry",
        error: `Provider returned ${response.status}: ${text.slice(0, 200)}`,
      };
    }

    const payload = (await response.json()) as any;
    const models = normaliseModelList(payload);

    if (models.length === 0) {
      return { models: entry.models, source: "registry", error: "Provider returned no models" };
    }

    return { models, source: "provider" };
  } catch (error: any) {
    return {
      models: entry.models,
      source: "registry",
      error: error?.name === "TimeoutError" ? "Model scan timed out" : error.message,
    };
  }
}

/**
 * Providers disagree on the shape of a model list: OpenAI-style uses
 * `{data:[{id}]}`, Anthropic uses `{data:[{id,display_name}]}`, Gemini uses
 * `{models:[{name:"models/x",displayName}]}`, and Cloudflare's catalogue nests
 * the array under `{result:[{id,name,task}]}`.
 */
function normaliseModelList(payload: any): ModelInfo[] {
  const raw: any[] = Array.isArray(payload)
    ? payload
    : payload?.data ?? payload?.models ?? payload?.result ?? [];

  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (!item) continue;
    const rawId = typeof item === "string" ? item : modelIdOf(item);
    if (typeof rawId !== "string" || rawId.length === 0) continue;

    // Gemini prefixes ids with "models/".
    const id = rawId.startsWith("models/") ? rawId.slice(7) : rawId;
    if (seen.has(id)) continue;
    seen.add(id);

    // A catalogue that carries a context window is the authoritative number;
    // context-aware routing uses it to keep a too-long request off a small model.
    const window = contextWindowOf(item);

    models.push({
      id,
      name: (typeof item === "object" && (item.display_name || item.displayName)) || id,
      ...(window !== null ? { contextWindow: window } : {}),
    });
  }

  // Chat-capable models first, then alphabetical, so pickers show useful ids up top.
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Which field of a catalogue row is the model's *address*.
 *
 * `id` is the obvious answer and is right for most providers, but Cloudflare's
 * catalogue gives each row a UUID `id` and keeps the address in `name`
 * (`@cf/meta/llama-3.1-8b-instruct`). Taking `id` there produced 73 entries that
 * looked like model names and were really UUIDs, so every test — and every
 * request routed to one — came back `No such model`.
 *
 * A model address almost always contains a slash (a vendor prefix or a path),
 * which a UUID never does, so a slash-bearing candidate wins over a bare one.
 * When none has a slash the order stays `id`, then `name`, then `model`, which
 * is what every other provider needs.
 */
function modelIdOf(item: any): string | undefined {
  const candidates = [item.id, item.name, item.model, item.slug]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  return candidates.find((value) => value.includes("/")) ?? candidates[0];
}

/**
 * The context window a catalogue row advertises, if any.
 *
 * Providers name this field in several ways (`contextWindow`, `context_window`,
 * `maxInputTokens`, `maxContextTokens`). Only a positive integer is accepted;
 * anything else yields null so a malformed value can never reorder a member.
 */
function contextWindowOf(item: any): number | null {
  if (!item || typeof item !== "object") return null;
  const value = item.contextWindow ?? item.context_window ?? item.maxInputTokens ?? item.maxContextTokens;
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}
