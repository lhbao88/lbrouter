import type { Connection, ModelInfo } from "../types.js";
import { getRegistryEntry, PROVIDERS } from "../providers/index.js";
import { getExecutor } from "../executors/index.js";
import { resolveProxyConfig } from "../net/resolveProxy.js";
import { proxyFetch } from "../net/proxyFetch.js";
import { ensureFreshConnection } from "../oauth/refresh.js";
import { updateConnection } from "../store/repos.js";

export interface TestResult {
  success: boolean;
  latencyMs: number;
  status: number;
  model?: string;
  error?: string;
  /** Short hint on how to fix the failure, when it is a recognisable one. */
  hint?: string;
}

function hintFor(status: number, error: string, note?: string): string | undefined {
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
    return "The provider reports no credit/billing on this account.";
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
      updateConnection(connection.id, { models: discovered.models });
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

  const startTime = Date.now();

  try {
    const fresh = await ensureFreshConnection(connection);
    const executor = getExecutor(connection.provider);
    const proxyConfig = resolveProxyConfig(fresh);

    const response = await executor.execute(
      model,
      {
        messages: [{ role: "user", content: "Say OK" }],
        max_tokens: 8,
        stream: false,
      },
      fresh.credentials,
      proxyConfig,
      fresh.baseUrl
    );

    const latencyMs = Date.now() - startTime;

    if (response.ok) {
      // Consume the body so the socket is released.
      await response.text().catch(() => "");
      updateConnection(connection.id, { lastError: null, cooldownUntil: null });
      return { success: true, latencyMs, status: response.status, model };
    }

    const error = (await executor.parseError(response)).slice(0, 400);
    updateConnection(connection.id, { lastError: error });
    return {
      success: false,
      latencyMs,
      status: response.status,
      model,
      error,
      hint: hintFor(response.status, error, entry.note),
    };
  } catch (error: any) {
    const latencyMs = Date.now() - startTime;
    const message =
      error?.name === "TimeoutError" ? "Request timed out" : error.message || String(error);
    updateConnection(connection.id, { lastError: message });
    return {
      success: false,
      latencyMs,
      status: 0,
      model,
      error: message,
      hint: hintFor(0, message, entry.note),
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
  if (!models || models.length === 0) return undefined;
  const chat = models.find((m) => !NON_CHAT.test(m.id));
  return (chat ?? models[0]).id;
}

/**
 * Work out where to ask for the model list.
 *
 * A connection with a custom endpoint must be scanned at *its* host, not the
 * registry's, so derive the models URL from the override by swapping the chat
 * path for /models. Falls back to the registry URL when there is no override.
 */
function resolveModelsUrl(connection: Connection, registryUrl?: string): string | undefined {
  const override = connection.baseUrl?.trim();
  if (!override) return registryUrl;

  try {
    const url = new URL(override);
    // ".../v1/chat/completions" → ".../v1/models"; anything else just gets
    // "/models" appended to the path it already has.
    url.pathname = url.pathname.replace(/\/chat\/completions\/?$/, "").replace(/\/$/, "") + "/models";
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
    // Copilot's catalogue needs the exchanged token too, not the GitHub one.
    const credentials = await executor.prepareCredentials(fresh.credentials, proxyConfig);
    const headers = executor.buildHeaders(credentials, false);
    delete headers["Content-Type"];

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
 * `{models:[{name:"models/x",displayName}]}`.
 */
function normaliseModelList(payload: any): ModelInfo[] {
  const raw: any[] = Array.isArray(payload)
    ? payload
    : payload?.data ?? payload?.models ?? [];

  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (!item) continue;
    const rawId = typeof item === "string" ? item : item.id || item.name || item.model;
    if (typeof rawId !== "string" || rawId.length === 0) continue;

    // Gemini prefixes ids with "models/".
    const id = rawId.startsWith("models/") ? rawId.slice(7) : rawId;
    if (seen.has(id)) continue;
    seen.add(id);

    models.push({
      id,
      name: (typeof item === "object" && (item.display_name || item.displayName)) || id,
    });
  }

  // Chat-capable models first, then alphabetical, so pickers show useful ids up top.
  return models.sort((a, b) => a.id.localeCompare(b.id));
}
