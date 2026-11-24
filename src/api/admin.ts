import { Hono } from "hono";
import type { Context } from "hono";
import { createHash, timingSafeEqual } from "node:crypto";
import { config, publicBaseUrl } from "../config.js";
import {
  createConnection,
  getAllConnections,
  getConnectionById,
  updateConnection,
  deleteConnection,
  createApiKey,
  getAllApiKeys,
  getApiKeysByUser,
  updateApiKey,
  rotateApiKey,
  deleteApiKey,
  getAllProxies,
  createProxy,
  updateProxy,
  deleteProxy,
  getAllCombos,
  getComboByName,
  createCombo,
  updateCombo,
  deleteCombo,
  getUsageLogs,
  getUsageSummary,
  getAccountsForIp,
  getComboActivity,
  clearUsageLogs,
} from "../store/repos.js";
import type { ApiKeyPolicy } from "../store/repos.js";
import { getLiveTraffic } from "../store/liveTraffic.js";
import {
  describeSettings,
  getEffectiveSettings,
  getSettings,
  resolvedPublicUrl,
  updateSetting,
  validateSetting,
  freeTokenBudget,
  freeTokenWindowStart,
} from "../settings.js";
import { REGISTRY, getRegistryEntry, resolveProviderKey } from "../providers/index.js";
import { resetRotation } from "../net/resolveProxy.js";
import { resolveProxyConfig } from "../net/resolveProxy.js";
import { signInActivepieces } from "../services/activepieces.js";
import { resolvePacing, defaultPacingFor, normalizePacing } from "../net/pacing.js";
import { closeDispatcher } from "../net/dispatchers.js";
import {
  getBroadcastSummary,
  listBroadcastBatches,
} from "../store/broadcastQueue.js";
import { callbackPage } from "../oauth/callbackPage.js";
import { forgetComboExhausted } from "../strategies/comboMemory.js";
import type { Connection, ComboStrategy, ModelInfo, ModelTestResult, Proxy, User } from "../types.js";
import { enabledModels, isModelEnabled, mergeScannedModels, servesModel } from "../services/models.js";
import { decodeJwtPayload } from "../executors/codex.js";
import {
  needsOwnPrefix,
  assignedPrefixes,
  suggestPrefix,
  validatePrefix,
  prefixFor,
} from "../providers/prefix.js";
import {
  getAllUsers,
  getUserById,
  updateUser,
  countAdmins,
  getWallet,
  getCreditBreakdown,
  adjustWallet,
  creditTopupWithBonus,
  getTransactions,
  getAllCatalog,
  getCatalogEntry,
  upsertCatalogEntry,
  deleteCatalogEntry,
  resetTimeBudget,
  getAllTopupRequests,
  getTopupRequest,
  resolveTopupRequest,
  countPendingTopups,
  getAllPaymentOrders,
  getRecentPaymentEvents,
  getReferralStats,
  getUserUsage,
  getUserFreeTokensUsed,
  getUserGiftTokens,
  getEarnedTokenBalance,
  getUserGiftRedemptions,
  usdToMicros,
  microsToUsd,
  createGiftCode,
  getAllGiftCodes,
  getGiftCode,
  setGiftCodeEnabled,
  getGiftRedemptions,
  getAllRewardEvents,
  getRewardEarners,
  deleteUserEverywhere,
} from "../store/userRepos.js";
import {
  sendTest,
  sendTopupResolved,
  queueBroadcast,
  drainBroadcastQueue,
  broadcastAllowanceLeft,
  isBroadcastDraining,
  sendAccountDisabled,
  isEmailConfigured,
} from "../services/mailer.js";
import { allPaymentProviders } from "../payments/index.js";
import { webhookUrl } from "../payments/http.js";
import { blockedEmailDomains, resolvedSmtp } from "../settings.js";
import { allRewardNetworks, liveRewardNetworks, rewardPayout } from "../rewards/index.js";
import { isDisposableEmail } from "../auth/disposableEmail.js";

const admin = new Hono();

const STRATEGIES: ComboStrategy[] = ["fallback", "round-robin", "fusion", "weighted", "cheapest"];

/**
 * Compare two secrets without leaking their contents through timing.
 *
 * `a !== b` returns as soon as it finds a differing byte, so how long the answer
 * takes reveals how much of a guessed prefix was right — enough to walk a token
 * out one character at a time. Digesting first also sidesteps timingSafeEqual's
 * requirement that both buffers be the same length (comparing raw values would
 * throw, or leak the length).
 */
function secretsMatch(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a).digest();
  const digestB = createHash("sha256").update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Read a JSON body, or explain what was wrong with it.
 *
 * Every handler needs this: an unguarded `await c.req.json()` throws on a
 * malformed or absent body, which Hono surfaces as a bare 500 — telling the
 * caller the server is broken when in fact their request was.
 */
async function readJson(c: Context): Promise<Record<string, any> | { __error: string }> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return { __error: "Request body must be valid JSON" };
  }
  // Arrays and primitives parse fine but break every `data.field` read below.
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { __error: "Request body must be a JSON object" };
  }
  return parsed as Record<string, any>;
}

function isBodyError(v: any): v is { __error: string } {
  return typeof v?.__error === "string";
}

/**
 * The allowance the dashboard shows: a number when a daily limit is set, or
 * null when it is unlimited. Null, not `Infinity`, because `Infinity` does not
 * survive `JSON.stringify` — it becomes `null` anyway, but only by accident.
 */
function remainingAllowanceLabel(): number | null {
  const left = broadcastAllowanceLeft();
  return Number.isFinite(left) ? left : null;
}

// Auth: Bearer <ADMIN_PASSWORD>
admin.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") return next();

  // The OAuth redirect lands in the browser without a header — it authenticates
  // through the unguessable `state` that matches an in-memory session instead.
  if (c.req.path === "/api/oauth/callback") return next();

  const authHeader = c.req.header("Authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

  if (!token || !secretsMatch(token, config.ADMIN_PASSWORD)) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  await next();
});

/**
 * Never send raw credentials to the browser. The dashboard only needs to know
 * whether a secret exists and how it ends.
 */
function publicConnection(conn: Connection) {
  const entry = getRegistryEntry(conn.provider);
  const secret = conn.credentials?.apiKey || conn.credentials?.accessToken || "";

  return {
    id: conn.id,
    provider: conn.provider,
    providerAlias: entry?.alias ?? conn.provider,
    providerName: entry?.display.name ?? conn.provider,
    providerIcon: entry?.display.icon,
    providerColor: entry?.display.color,
    /**
     * The wire format this endpoint speaks, so the dashboard can show and edit
     * which one it is (the "format" control on Edit endpoint) without having to
     * map the registry id itself.
     */
    format: entry?.transport.format ?? "openai",
    label: conn.label,
    authType: conn.authType,
    /**
     * Which account this login belongs to, for telling several accounts of one
     * provider apart. Read from the id_token's own claims — nothing secret, and
     * only present on OAuth connections that returned one.
     */
    account: conn.authType === "oauth" ? accountIdentity(conn) : null,
    baseUrl: conn.baseUrl,
    /**
     * The name given to a self-hosted endpoint, and nothing for a provider whose
     * own display name already says what it is. The dashboard reads it as the
     * group title, which is what stops a dozen compatible endpoints from all
     * being called "OpenAI-compatible".
     */
    endpointName: conn.endpointName || null,
    /**
     * The prefix this endpoint's models are addressed under. Null for a provider
     * the registry already names, whose alias is the prefix.
     */
    modelPrefix: conn.modelPrefix || null,
    /**
     * The headers this endpoint's server requires, so the Edit-endpoint dialog
     * can show them. Endpoint-level, shared with every key on the URL.
     */
    headers: conn.headers ?? {},
    /** What a model id from this connection actually looks like. */
    modelPrefixInUse: prefixFor(conn),
    /** The operator's free-text note on this account's provider. */
    note: conn.note ?? "",
    hasCredentials: secret.length > 0,
    credentialPreview: secret ? `…${secret.slice(-4)}` : null,
    tokenExpiresAt: conn.credentials?.expiresAt ?? null,
    proxyIds: conn.proxyIds,
    proxyStrategy: conn.proxyStrategy,
    /** True when a failed proxy must not fall back to the host's own address. */
    proxyPinned: conn.proxyPinned,
    enabled: conn.enabled,
    cooldownUntil: conn.cooldownUntil,
    lastError: conn.lastError,
    weight: conn.weight,
    priority: conn.priority,
    /** The stored override, or null when the connection uses its category default. */
    pacing: conn.pacing,
    /** What pacing actually applies right now — the override, or the resolved default. */
    pacingEffective: resolvePacing(conn),
    /** The category default, for the form to show as the placeholder/reset value. */
    pacingDefault: defaultPacingFor(conn.authType),
    models: conn.models,
    /** How many of them will actually be routed to — what the card should count. */
    enabledModelCount: conn.models.filter(isModelEnabled).length,
    stats: conn.stats,
    createdAt: conn.createdAt,
    updatedAt: conn.updatedAt,
  };
}

/**
 * The name already given to this endpoint, if any connection points at it.
 *
 * Adding a second key to a known gateway should not ask for its name again — and
 * more importantly should not let a typo produce two spellings of one endpoint,
 * which would split its keys across two groups in the dashboard.
 */
function existingEndpointName(baseUrl: string): string {
  if (!baseUrl) return "";
  for (const conn of getAllConnections()) {
    if (conn.baseUrl === baseUrl && conn.endpointName) return conn.endpointName;
  }
  return "";
}

/**
 * The prefix a new compatible connection should use.
 *
 * Three cases, in order:
 *
 *  1. The endpoint already exists (same URL) and has a prefix — reuse it, and
 *     refuse a *different* value rather than silently substituting the stored
 *     one. The prefix belongs to the endpoint, not to the key being added: one
 *     server addresses its models one way, so a request naming another prefix
 *     for it is a misunderstanding worth reporting. Accepting it and storing
 *     something else would leave the caller believing they had chosen an
 *     address their models do not actually answer to.
 *  2. The caller supplied one — validate it, and reject a collision rather than
 *     silently picking something else, for the same reason: a prefix is an
 *     address they may already have written into a client config.
 *  3. Otherwise suggest one from the endpoint's name, made unique.
 *
 * Returns the prefix, or `{ error }` for a request that cannot be honoured.
 */
function resolveModelPrefix(
  requested: unknown,
  endpointName: string,
  baseUrl: string,
  providerId: string
): string | { error: string } {
  const siblings = getAllConnections();
  const used = assignedPrefixes(siblings);

  const supplied = String(requested ?? "").trim().toLowerCase();

  /**
   * An endpoint that already exists keeps the prefix it was created with, and
   * says so when asked to take a different one.
   *
   * This is what makes the prefix an endpoint property in practice rather than
   * only in the UI: the second, third and tenth key added to a gateway inherit
   * its address, and cannot drift from it.
   */
  if (baseUrl) {
    const existing = siblings.find((c) => c.baseUrl === baseUrl && c.modelPrefix);
    if (existing) {
      if (supplied && supplied !== existing.modelPrefix) {
        return {
          error:
            `This endpoint already uses the prefix "${existing.modelPrefix}", which every API key on it shares. ` +
            `Models from it are addressed "${existing.modelPrefix}/<model-id>" — remove the endpoint and add it again to change that.`,
        };
      }
      return existing.modelPrefix;
    }
  }

  if (supplied) {
    const invalid = validatePrefix(supplied);
    if (invalid) return { error: invalid };
    // `used` already carries every registry alias and the caller's own
    // current connections, so this catches both kinds of collision.
    if (used.has(supplied)) {
      return {
        error: `The prefix "${supplied}" is already used by another provider or endpoint. Pick a different one.`,
      };
    }
    return supplied;
  }

  return suggestPrefix(endpointName, providerId, used);
}

/**
 * The signed-in account behind an OAuth connection, for distinguishing several
 * of the same provider. Prefers an email; falls back to a name or subject.
 *
 * Read from the id_token (then the access token) as unverified claims — these
 * are our own tokens and the value is only ever shown, never trusted. Returns
 * null when nothing identifying is present, e.g. a device-flow token with no
 * profile scope.
 */
function accountIdentity(conn: Connection): string | null {
  const stored = conn.credentials?.providerSpecificData?.accountEmail;
  if (typeof stored === "string" && stored) return stored;

  for (const token of [conn.credentials?.idToken, conn.credentials?.accessToken]) {
    const claims = decodeJwtPayload(token);
    if (!claims) continue;
    const email = claims.email ?? claims.preferred_username;
    if (typeof email === "string" && email) return email;
    const name = claims.name;
    if (typeof name === "string" && name) return name;
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────────────
// Meta
// ────────────────────────────────────────────────────────────────────────────────

admin.get("/registry", (c) => {
  const providers = REGISTRY.map((entry) => ({
    id: entry.id,
    alias: entry.alias,
    name: entry.display.name,
    icon: entry.display.icon,
    color: entry.display.color,
    website: entry.display.website,
    category: entry.category,
    accountLogin: entry.accountLogin === true,
    /**
     * Omitted from the add-provider pickers but still resolvable by id, so a
     * connection made before it was retired keeps rendering. See
     * `RegistryEntry.hidden`.
     */
    hidden: entry.hidden === true,
    format: entry.transport.format,
    apiKeyUrl: entry.apiKeyUrl ?? null,
    note: entry.note ?? null,
    tosWarning: entry.tosWarning ?? null,
    canScanModels: Boolean(entry.transport.modelsUrl),
    /**
     * Whether the Add-a-key form must ask for an endpoint. The compatible
     * entries have always needed it; a provider whose address carries account
     * data (Sim's workspace) needs it too, and declares it here rather than
     * being special-cased in the dashboard.
     */
    needsBaseUrl: entry.needsBaseUrl === true || entry.compatibleEndpoint === true,
    /**
     * This entry serves any server of its format, so it gets an endpoint URL,
     * a name and a model prefix per connection. The dashboard reads this rather
     * than naming the ids, which is what lets a fourth format be a registry
     * entry alone.
     */
    compatibleEndpoint: entry.compatibleEndpoint === true,
    models: entry.models,
    authTypes: [
      ...(entry.oauth || entry.accountLogin ? ["oauth"] : []),
      ...(entry.category === "oauth" && !entry.apiKeyUrl ? [] : ["apikey"]),
    ],
    oauth: entry.oauth
      ? { flow: entry.oauth.flow, scopes: entry.oauth.scopes }
      : null,
  }));

  return c.json(providers);
});

admin.get("/meta", (c) => {
  // resolvedPublicUrl: the admin-set domain (Settings → Public URL) wins over the
  // PUBLIC_URL env and the bind address, so the examples show the real domain.
  const base = resolvedPublicUrl();
  return c.json({
    baseUrl: `${base}/v1`,
    chatCompletionsUrl: `${base}/v1/chat/completions`,
    responsesUrl: `${base}/v1/responses`,
    anthropicMessagesUrl: `${base}/v1/messages`,
    modelsUrl: `${base}/v1/models`,
    strategies: STRATEGIES,
    settings: getEffectiveSettings(),
    settingsSchema: describeSettings(),
  });
});

admin.patch("/settings", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  // Validated against a declared schema rather than written through blind. An
  // unchecked store silently accepts a typo'd key, and the setting the user
  // thought they changed goes on not existing with no sign anything went wrong.
  const applied: Record<string, number | boolean | string> = {};
  for (const [key, value] of Object.entries(data)) {
    const result = validateSetting(key, value);
    if ("error" in result) return c.json({ error: result.error }, 400);
    applied[key] = result.value;
  }

  for (const [key, value] of Object.entries(applied)) updateSetting(key, value);
  return c.json(getEffectiveSettings());
});

// ────────────────────────────────────────────────────────────────────────────────
// Connections
// ────────────────────────────────────────────────────────────────────────────────

admin.get("/connections", (c) => {
  return c.json(getAllConnections().map(publicConnection));
});

admin.post("/activepieces/login", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const email = typeof data.email === "string" ? data.email.trim() : "";
  const password = typeof data.password === "string" ? data.password : "";
  if (!email || !password || email.length > 320 || password.length > 4096) return c.json({ error: "Enter your Activepieces email and password." }, 400);
  const existing = data.connectionId ? getConnectionById(String(data.connectionId)) : null;
  if (data.connectionId && (!existing || existing.provider !== "activepieces")) return c.json({ error: "Activepieces connection not found" }, 404);
  const known = new Set(getAllProxies().map(p => p.id));
  const proxyIds = existing?.proxyIds ?? (Array.isArray(data.proxyIds) ? data.proxyIds.filter((id: unknown): id is string => typeof id === "string" && known.has(id)) : []);
  const draft = { id: "activepieces-login", authType: "oauth", proxyIds, proxyStrategy: "none", proxyPinned: true } as Connection;
  try {
    const credentials = await signInActivepieces(email, password, resolveProxyConfig(existing ?? draft));
    const connection = existing
      ? updateConnection(existing.id, { credentials, lastError: null, cooldownUntil: null, enabled: true })
      : createConnection({ provider: "activepieces", authType: "oauth", label: typeof data.label === "string" && data.label.trim() ? data.label.trim() : email,
          credentials, proxyIds, proxyStrategy: "none", proxyPinned: true, enabled: true, cooldownUntil: null, lastError: null,
          weight: 1, priority: 0, models: getRegistryEntry("activepieces")!.models });
    return c.json(publicConnection(connection!), existing ? 200 : 201);
  } catch (error) {
    // Never return the upstream body, credentials or transport configuration.
    return c.json({ error: error instanceof Error && error.message.startsWith("Activepieces") ? error.message : "Could not reach Activepieces. Check the proxy/network and try again." }, 400);
  }
});

admin.get("/connections/:id", (c) => {
  const conn = getConnectionById(c.req.param("id"));
  if (!conn) return c.json({ error: "Connection not found" }, 404);
  return c.json(publicConnection(conn));
});

admin.post("/connections", async (c) => {
  try {
    const data = await readJson(c);
    if (isBodyError(data)) return c.json({ error: data.__error }, 400);

    const entry = resolveProviderKey(data.provider);
    if (!entry) return c.json({ error: `Unknown provider: ${data.provider}` }, 400);

    const authType = data.authType === "oauth" ? "oauth" : "apikey";
    if (authType === "oauth") {
      return c.json(
        { error: "Use POST /api/oauth/start to create an OAuth connection" },
        400
      );
    }

    // A self-hosted endpoint replaces the registry URL, so it is required here
    // and rejected everywhere else — a stray override would silently redirect a
    // real provider's traffic.
    const wantsCustomEndpoint = entry.compatibleEndpoint === true;
    /**
     * A provider can ask for an endpoint without being a compatible entry, and
     * the two are not the same thing: the compatible entries take *any* server,
     * so their URL is completed with a protocol path, while a provider with a
     * fixed API but an account-specific address (Sim's workspace) wants exactly
     * what the user typed. `needsBaseUrl` is that request; `wantsCustomEndpoint`
     * stays what decides whether the URL is rewritten.
     */
    const needsBaseUrl = entry.needsBaseUrl === true || wantsCustomEndpoint;
    let baseUrl = "";
    if (needsBaseUrl) {
      if (!data.baseUrl) {
        return c.json(
          { error: `An endpoint URL is required for an ${entry.display.name} connection` },
          400
        );
      }
      const raw = String(data.baseUrl);
      const normalised = wantsCustomEndpoint
        ? normaliseEndpointUrl(raw, endpointFormatFor(entry.id))
        : validEndpointUrl(raw);
      if (typeof normalised !== "string") return c.json({ error: normalised.error }, 400);
      baseUrl = normalised;
    } else if (data.baseUrl) {
      return c.json(
        { error: `${entry.display.name} has a fixed endpoint — remove baseUrl.` },
        400
      );
    }

    // Local servers (Ollama, vLLM, llama.cpp) usually have no key, but routing
    // skips a connection with empty credentials, so keep a placeholder token.
    const apiKey = String(data.credentials?.apiKey ?? "").trim();
    if (!apiKey && !wantsCustomEndpoint) {
      return c.json({ error: "An API key is required for apikey connections" }, 400);
    }

    // Only keep proxy ids that exist, so a stale id cannot break routing later.
    const knownProxies = new Set(getAllProxies().map((p) => p.id));
    const proxyIds: string[] = (data.proxyIds || []).filter((id: string) =>
      knownProxies.has(id)
    );

    /**
     * The endpoint's name is stored per connection but describes the server, so
     * a second key added to an endpoint that already has one inherits the name
     * rather than starting blank. The explicit value always wins.
     */
    const endpointName =
      String(data.endpointName ?? "").trim() ||
      (wantsCustomEndpoint ? existingEndpointName(baseUrl) : "");

    /**
     * The endpoint's model prefix, chosen here and never changed afterwards.
     *
     * A second key on a known URL inherits the endpoint's existing prefix, the
     * same way it inherits the name — otherwise the two keys would address the
     * same models under two different prefixes. A genuinely new endpoint gets
     * the caller's value if it supplied one, else one suggested from the name.
     */
    const modelPrefix = wantsCustomEndpoint
      ? resolveModelPrefix(data.modelPrefix, endpointName, baseUrl, entry.id)
      : "";
    if (typeof modelPrefix === "object") return c.json({ error: modelPrefix.error }, 400);

    /**
     * Request headers the endpoint's server requires, validated at the door.
     *
     * A second key on a known URL inherits them the same way it inherits the
     * name and prefix: they describe the server, so a key that did not restate
     * them is not asking for a different server. Only compatible endpoints have
     * them — a fixed provider's headers are the registry's business.
     */
    let headers: Record<string, string> = {};
    if (data.headers !== undefined) {
      if (!wantsCustomEndpoint) {
        return c.json({ error: `${entry.display.name} has a fixed endpoint — request headers are not overridable.` }, 400);
      }
      const parsed = parseRequestHeaders(data.headers);
      if ("error" in parsed) return c.json({ error: parsed.error }, 400);
      headers = parsed;
    } else if (wantsCustomEndpoint) {
      headers = existingEndpointHeaders(baseUrl);
    }

    const connection = createConnection({
      provider: entry.id,
      label: data.label?.trim() || `${entry.display.name} key`,
      endpointName,
      modelPrefix,
      headers,
      note: typeof data.note === "string" ? data.note.slice(0, 2000) : "",
      authType,
      credentials: { apiKey: apiKey || "no-auth" },
      baseUrl,
      proxyIds,
      proxyStrategy:
        proxyIds.length > 0 ? normaliseProxyStrategy(data.proxyStrategy) : "none",
      // This route only creates API-key connections; an OAuth one is unpinned
      // unless the caller asks. Account logins are pinned where they are
      // created (oauthService), see migration022 / resolveProxyConfig.
      proxyPinned: data.proxyPinned === true,
      enabled: data.enabled !== false,
      cooldownUntil: null,
      lastError: null,
      weight: clampNumber(data.weight, 1, 0.01, 1000),
      priority: clampNumber(data.priority, 0, 0, 100),
      pacing: parsePacing(data.pacing),
      models: sanitiseModels(data.models) ?? entry.models,
    });

    return c.json(publicConnection(connection), 201);
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

admin.patch("/connections/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = getConnectionById(id);
    if (!existing) return c.json({ error: "Connection not found" }, 404);

    const data = await readJson(c);
    if (isBodyError(data)) return c.json({ error: data.__error }, 400);
    const patch: Partial<Connection> = {};

    if (typeof data.label === "string") patch.label = data.label.trim();
    if (typeof data.enabled === "boolean") patch.enabled = data.enabled;

    /**
     * Renaming an endpoint renames it for every key on it.
     *
     * The name belongs to the server, and the dashboard groups by it, so leaving
     * the other connections on the old spelling would split one endpoint into
     * two groups. Renaming is therefore a statement about the endpoint.
     */
    /**
     * The model prefix is deliberately not editable.
     *
     * It is an address, not a label: a combo stores `prefix/model-id` and so
     * does every client config, so rewriting it would break all of them at once
     * with no way to find out what they used to say. Re-pointing an endpoint is
     * a new connection, which is what the endpoint list is for. Refused with the
     * reason rather than ignored, so a caller is not left believing it changed.
     */
    if (data.modelPrefix !== undefined) {
      return c.json(
        {
          error:
            "The model prefix cannot be changed — combos and client configs address models by it. Remove this connection and add it again under the prefix you want.",
        },
        400
      );
    }

    /**
     * Endpoint request headers are the endpoint's, not one key's.
     *
     * They describe what the *server* requires of every caller, so accepting
     * them here would let one key on a URL diverge from its siblings and make
     * the same server answer one key and refuse another. Refused with the
     * reason rather than ignored, like `modelPrefix`.
     */
    if (data.headers !== undefined) {
      return c.json(
        {
          error:
            "Request headers belong to the endpoint, not to one key — edit them from the endpoint's Edit endpoint dialog so every key on it shares them.",
        },
        400
      );
    }

    if (typeof data.endpointName === "string") {
      if (!needsOwnPrefix(existing.provider)) {
        return c.json({ error: "Only compatible connections have a named endpoint." }, 400);
      }
      const name = data.endpointName.trim();
      patch.endpointName = name;
      if (existing.baseUrl) {
        for (const sibling of getAllConnections()) {
          if (sibling.id !== id && sibling.baseUrl === existing.baseUrl) {
            updateConnection(sibling.id, { endpointName: name });
          }
        }
      }
    }
    if (typeof data.baseUrl === "string") {
      // Only the custom provider may carry an override; see POST for why.
      if (!needsOwnPrefix(existing.provider)) {
        return c.json({ error: "Only compatible connections have an editable endpoint." }, 400);
      }
      const normalised = normaliseEndpointUrl(data.baseUrl, endpointFormatFor(existing.provider));
      if (typeof normalised !== "string") return c.json({ error: normalised.error }, 400);
      patch.baseUrl = normalised;

      /**
       * A URL change moves the whole endpoint, not one key out of it.
       *
       * The endpoint *is* the URL — that is the key the dashboard groups by and
       * the thing a name is attached to. Re-pointing one connection alone left
       * its siblings behind at the old address, which silently split one
       * endpoint into two groups and stranded the name on the half the user was
       * not editing. Moving one key to a different server is instead a new
       * connection, which is what the endpoint list is for.
       */
      if (existing.baseUrl && normalised !== existing.baseUrl) {
        for (const sibling of getAllConnections()) {
          if (sibling.id !== id && sibling.baseUrl === existing.baseUrl) {
            updateConnection(sibling.id, { baseUrl: normalised });
          }
        }
      }
    }
    if (typeof data.note === "string") {
      /**
       * The note describes the provider, and the dashboard shows one per group,
       * so it is copied to every connection in that group: the same URL for a
       * compatible endpoint, the same registry id otherwise. Writing it to the
       * one key a card happened to be headed by would leave the note stranded on
       * a sibling the operator never opened.
       */
      const note = data.note.slice(0, 2000);
      patch.note = note;
      const sameGroup = (c: Connection) =>
        needsOwnPrefix(existing.provider)
          ? c.baseUrl === existing.baseUrl
          : c.provider === existing.provider;
      for (const sibling of getAllConnections()) {
        if (sibling.id !== id && sameGroup(sibling)) {
          updateConnection(sibling.id, { note });
        }
      }
    }
    if (data.weight !== undefined) patch.weight = clampNumber(data.weight, 1, 0.01, 1000);
    if (data.priority !== undefined) patch.priority = clampNumber(data.priority, 0, 0, 100);
    // `null` resets to the category default; an object overrides it.
    if (data.pacing !== undefined) patch.pacing = parsePacing(data.pacing);
    if (Array.isArray(data.proxyIds)) {
      const knownProxies = new Set(getAllProxies().map((p) => p.id));
      const proxyIds: string[] = data.proxyIds.filter((pid: string) => knownProxies.has(pid));
      patch.proxyIds = proxyIds;
      patch.proxyStrategy =
        proxyIds.length > 0
          ? normaliseProxyStrategy(data.proxyStrategy ?? existing.proxyStrategy)
          : "none";
    } else if (data.proxyStrategy) {
      patch.proxyStrategy = normaliseProxyStrategy(data.proxyStrategy);
    }
    // An account-login connection is never allowed to rotate its egress, so a
    // stored round-robin/random here would only mislead the dashboard — the
    // router already forces "none" at resolve time. Keep the two in step.
    if (existing.authType === "oauth" && patch.proxyStrategy && patch.proxyStrategy !== "none") {
      patch.proxyStrategy = "none";
    }
    if (typeof data.proxyPinned === "boolean") patch.proxyPinned = data.proxyPinned;
    // The round-robin cursor indexes into the old proxy list, so drop it
    // whenever that list or the strategy changes.
    if (patch.proxyIds || patch.proxyStrategy) resetRotation(id);
    if (Array.isArray(data.models)) patch.models = sanitiseModels(data.models) ?? [];

    // Only overwrite credentials when a new secret was actually supplied.
    if (data.credentials?.apiKey) {
      patch.credentials = {
        ...existing.credentials,
        apiKey: String(data.credentials.apiKey).trim(),
      };
      patch.lastError = null;
      patch.cooldownUntil = null;
    }

    // Clearing the cooldown is an explicit "try this again now" action.
    if (data.clearCooldown) {
      patch.cooldownUntil = null;
      patch.lastError = null;
    }

    const connection = updateConnection(id, patch);
    return c.json(publicConnection(connection!));
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

admin.delete("/connections/:id", (c) => {
  const id = c.req.param("id");
  if (!deleteConnection(id)) return c.json({ error: "Connection not found" }, 404);
  return c.json({ success: true });
});

// ────────────────────────────────────────────────────────────────────────────────
// Endpoints
// ────────────────────────────────────────────────────────────────────────────────
/**
 * A compatible endpoint's shared properties, addressed by URL.
 *
 * There is no `endpoints` table: an endpoint *is* its URL, and the name and model
 * prefix that describe it are copied onto every connection pointing at it. That
 * is what makes them shared — the dashboard groups by URL, so a key carrying a
 * different name or prefix from its siblings would split one server into two
 * groups, and (for a prefix) give one server's models two addresses.
 *
 * So the operations that concern the endpoint as a whole live here rather than on
 * `PATCH /connections/:id`, which is about one key. Both routes resolve the same
 * `baseUrl` to every connection on it and apply the change to all of them.
 */

/** Every connection pointing at this endpoint's URL. */
function endpointConnections(baseUrl: string): Connection[] {
  if (!baseUrl) return [];
  return getAllConnections().filter((conn) => conn.baseUrl === baseUrl);
}

/**
 * The endpoint a request means, or an explanation.
 *
 * The URL is matched exactly: it is the identity the dashboard groups by, and
 * normalising it here would let a typo silently address a *different* endpoint
 * than the one the caller had in mind.
 */
function findEndpoint(baseUrl: unknown): Connection[] | { error: string; status: 400 | 404 } {
  const url = String(baseUrl ?? "").trim();
  if (!url) return { error: "An endpoint URL is required.", status: 400 };

  const conns = endpointConnections(url);
  if (conns.length === 0) {
    return { error: `No endpoint is configured at "${url}".`, status: 404 };
  }
  if (!needsOwnPrefix(conns[0].provider)) {
    return { error: `${conns[0].provider} has a fixed endpoint and no name or prefix of its own.`, status: 400 };
  }
  return conns;
}

admin.get("/endpoints", (c) => {
  const conns = findEndpoint(c.req.query("baseUrl"));
  if (!Array.isArray(conns)) return c.json({ error: conns.error }, conns.status);

  return c.json({
    baseUrl: conns[0].baseUrl,
    provider: conns[0].provider,
    /** The wire format, so the Edit dialog can preselect the current one. */
    format: endpointFormatFor(conns[0].provider),
    endpointName: conns[0].endpointName || null,
    modelPrefix: conns[0].modelPrefix || null,
    /** What models are actually addressed by, prefix or fallback alias. */
    modelPrefixInUse: prefixFor(conns[0]),
    /**
     * The headers this server requires of every caller. Read from whichever key
     * carries them: a row written before the column existed has `{}` even on an
     * endpoint whose other keys were given some.
     */
    headers: conns.find((conn) => Object.keys(conn.headers ?? {}).length > 0)?.headers ?? {},
    note: conns[0].note || "",
    keys: conns.length,
  });
});

/**
 * Rename an endpoint, re-point it, and give a prefix to one that predates
 * prefixes.
 *
 * The prefix may be set only when the endpoint has none: every connection made
 * before migration 007 has an empty one, and falls back to the registry alias
 * (`custom/…`) — so filling it in once, on purpose, is a fix rather than a
 * change of address. Anything already carrying a prefix is refused, because a
 * combo and every client config store `prefix/model-id` and rewriting it would
 * break all of them at once with no record of what they used to say.
 */
admin.patch("/endpoints", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const conns = findEndpoint(data.baseUrl);
  if (!Array.isArray(conns)) return c.json({ error: conns.error }, conns.status);

  const patch: Partial<Connection> = {};

  /**
   * Switching the endpoint's wire format.
   *
   * A gateway may serve Chat Completions one day and Responses the next (often
   * as a different path on the same host), and the prefix — which is what every
   * client and combo addresses — must survive that switch. The registry entry
   * is what encodes the format, so switching it means moving the whole endpoint
   * to the sibling compatible entry: same URL, same name, same prefix, new path
   * completion. The endpoint's other keys follow; leaving any behind would split
   * one server into two groups.
   */
  let formatForUrl = endpointFormatFor(conns[0].provider);
  if (data.format !== undefined) {
    const requested = String(data.format);
    const targetProvider = providerForFormat(requested);
    if (!targetProvider) {
      return c.json(
        {
          error:
            `Unknown format "${requested}". Use one of: ` +
            REGISTRY.filter((e) => e.compatibleEndpoint).map((e) => e.transport.format).join(", ") +
            ".",
        },
        400
      );
    }
    formatForUrl = endpointFormatFor(targetProvider);
    if (targetProvider !== conns[0].provider) {
      /**
       * A prefix is unique across every endpoint. The current endpoint owns its
       * own, so the check must exclude the connections being moved — otherwise
       * the endpoint collides with itself and the switch is refused.
       */
      const movedIds = new Set(conns.map((c) => c.id));
      const prefix = conns.find((c) => c.modelPrefix)?.modelPrefix ?? "";
      if (prefix) {
        const clash = getAllConnections().find(
          (c) => !movedIds.has(c.id) && needsOwnPrefix(c.provider) && prefixFor(c) === prefix
        );
        if (clash) {
          return c.json(
            {
              error:
                `Another endpoint (${clash.endpointName || clash.baseUrl}) already answers to the prefix "${prefix}". ` +
                `Switching this endpoint would make both address the same models — rename or remove the other one first.`,
            },
            400
          );
        }
      }
      patch.provider = targetProvider;
    }
  }

  /**
   * Re-pointing the URL moves the whole endpoint.
   *
   * The URL is the identity a name and prefix are attached to and the key the
   * dashboard groups by, so this has always been a change to all of its keys
   * rather than to one — keeping only the one key behind at the old address
   * would split the endpoint in two, with its name stranded on the half the user
   * was not editing.
   */
  if (typeof data.newBaseUrl === "string") {
    // Completed with the *new* format's path, so switching to Responses turns
    // ".../v1/chat/completions" into ".../v1/responses" rather than re-appending
    // the old one. The previous format's path is stripped first, so a URL that
    // already carries the old endpoint path is rewritten rather than doubled.
    const normalised = normaliseEndpointUrlForFormat(data.newBaseUrl, formatForUrl);
    if (typeof normalised !== "string") return c.json({ error: normalised.error }, 400);
    patch.baseUrl = normalised;
  } else if (patch.provider && conns[0].baseUrl) {
    // The format changed but the caller did not resend the URL: keep the endpoint
    // where it is and re-complete its path for the new format.
    const renormalised = normaliseEndpointUrlForFormat(conns[0].baseUrl, formatForUrl);
    if (typeof renormalised === "string") patch.baseUrl = renormalised;
  }

  if (typeof data.endpointName === "string") {
    patch.endpointName = data.endpointName.trim();
  }

  if (typeof data.note === "string") {
    patch.note = data.note.slice(0, 2000);
  }

  /**
   * The headers this server requires — the whole endpoint's, not one key's.
   *
   * Applied through the same fan-out below that moves a name or a URL, so every
   * key on the endpoint follows. An empty object clears them, which is a real
   * state: the endpoint no longer needs an override, and leaving stale ones would
   * keep sending a client identity nobody asked for.
   */
  if (data.headers !== undefined) {
    const parsed = parseRequestHeaders(data.headers);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    patch.headers = parsed;
  }

  if (data.modelPrefix !== undefined) {
    const current = conns.find((conn) => conn.modelPrefix)?.modelPrefix ?? "";
    const supplied = String(data.modelPrefix ?? "").trim().toLowerCase();

    if (current && supplied !== current) {
      return c.json(
        {
          error:
            `The model prefix cannot be changed — combos and client configs address models by it. ` +
            `This endpoint uses "${current}"; add it again under the prefix you want instead.`,
        },
        400
      );
    }

    if (!current && supplied) {
      const invalid = validatePrefix(supplied);
      if (invalid) return c.json({ error: invalid }, 400);
      if (assignedPrefixes(getAllConnections()).has(supplied)) {
        return c.json(
          { error: `The prefix "${supplied}" is already used by another provider or endpoint. Pick a different one.` },
          400
        );
      }
      patch.modelPrefix = supplied;
    }
  }

  for (const conn of conns) updateConnection(conn.id, patch);
  return c.json(publicConnection(getConnectionById(conns[0].id)!));
});

admin.post("/connections/:id/test", async (c) => {
  const connection = getConnectionById(c.req.param("id"));
  if (!connection) return c.json({ error: "Connection not found" }, 404);

  const model = c.req.query("model") || undefined;
  const { testConnection } = await import("../services/connectionTest.js");
  return c.json(await testConnection(connection, model));
});

admin.post("/connections/:id/models/refresh", async (c) => {
  const connection = getConnectionById(c.req.param("id"));
  if (!connection) return c.json({ error: "Connection not found" }, 404);

  try {
    const { discoverModels } = await import("../services/connectionTest.js");
    const result = await discoverModels(connection);
    /**
     * A scan that found nothing must not erase what the user typed by hand.
     *
     * `discoverModels` reports `source: "registry"` whenever the provider's
     * catalogue could not be read — a wrong path, a rejected key, a 405. That
     * list is a *fallback*, not the provider's answer, and merging it over the
     * connection replaced the operator's own ids with the registry's (often
     * empty) curated set. From the outside that is a scan silently deleting
     * models. Only a `provider` result is authoritative; anything else leaves
     * the stored list alone and reports the error to the caller instead.
     */
    if (result.source !== "provider") {
      return c.json({ ...result, models: connection.models });
    }

    // A rescan is an update, not a reset: whatever was switched off stays off.
    const models = mergeScannedModels(result.models, connection.models);
    updateConnection(connection.id, { models });
    return c.json({ ...result, models });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

/**
 * Test one specific model and remember the verdict.
 *
 * The connection-level test only ever speaks for whichever model it happened to
 * pick, so "the connection works" and "this model works" are different claims —
 * an account can hold a valid key and still be denied a single model it is not
 * entitled to. The verdict is stored on the model so the answer survives a
 * reload and the combo picker can show which ids are known good.
 */
admin.post("/connections/:id/models/test", async (c) => {
  const connection = getConnectionById(c.req.param("id"));
  if (!connection) return c.json({ error: "Connection not found" }, 404);

  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const model = typeof data.model === "string" ? data.model.trim() : "";
  if (!model) return c.json({ error: "'model' is required" }, 400);

  const { testConnection } = await import("../services/connectionTest.js");
  const result = await testConnection(connection, model);

  const lastTest: ModelTestResult = { ok: result.success, at: new Date().toISOString() };
  if (Number.isFinite(result.latencyMs)) lastTest.latencyMs = result.latencyMs;
  if (result.status) lastTest.status = result.status;
  if (result.error) lastTest.error = result.error.slice(0, 400);

  /**
   * Re-read rather than patching the list captured above: the test itself can
   * write to the connection (a first scan, a refreshed token), and saving a
   * stale copy would undo that.
   */
  const current = getConnectionById(connection.id);
  if (current) {
    const known = current.models.some((m) => m.id === model);
    const models = known
      ? current.models.map((m) => (m.id === model ? { ...m, lastTest } : m))
      : // Testing a model nobody had listed yet is how a curated-only provider
        // gets its first entry, so keep it instead of discarding the result.
        [...current.models, { id: model, name: model, lastTest }];
    updateConnection(connection.id, { models });
  }

  return c.json({ ...result, lastTest });
});

/** Switch one model on or off without losing it from the list. */
admin.patch("/connections/:id/models", async (c) => {
  const connection = getConnectionById(c.req.param("id"));
  if (!connection) return c.json({ error: "Connection not found" }, 404);

  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const model = typeof data.model === "string" ? data.model.trim() : "";
  if (!model) return c.json({ error: "'model' is required" }, 400);
  if (typeof data.enabled !== "boolean") {
    return c.json({ error: "'enabled' must be true or false" }, 400);
  }
  if (!connection.models.some((m) => m.id === model)) {
    return c.json({ error: `This connection does not list "${model}"` }, 404);
  }

  const models = connection.models.map((m) =>
    m.id === model ? { ...m, enabled: data.enabled } : m
  );
  updateConnection(connection.id, { models });
  return c.json({ models });
});

/** Replace a connection's model list with a manually entered one. */
admin.put("/connections/:id/models", async (c) => {
  const connection = getConnectionById(c.req.param("id"));
  if (!connection) return c.json({ error: "Connection not found" }, 404);

  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const models = sanitiseModels(data.models);
  if (!models) return c.json({ error: "'models' must be an array" }, 400);

  /**
   * Manual entry is a list of bare ids, which would drop the on/off state and
   * the test verdicts of every model that is staying. Merge the other way round
   * from a scan: the submitted list decides membership, the stored one decides
   * what is already known about each survivor.
   */
  updateConnection(connection.id, { models: mergeScannedModels(models, connection.models) });
  return c.json({ models: getConnectionById(connection.id)?.models ?? models });
});

// ────────────────────────────────────────────────────────────────────────────────
// OAuth login
// ────────────────────────────────────────────────────────────────────────────────

admin.post("/oauth/start", async (c) => {
  try {
    const data = await readJson(c);
    if (isBodyError(data)) return c.json({ error: data.__error }, 400);

    const svc = await import("../services/oauthService.js");
    if (data.connectionId) {
      const session = await svc.startReauth(data.connectionId);
      return c.json(svc.publicSession(session));
    }
    // A fresh sign-in may be given proxies to egress through, so the account is
    // never seen signing in from this host's own address. Only known ids are
    // kept, the same guard the connection routes apply.
    const knownProxies = new Set(getAllProxies().map((p) => p.id));
    const proxyIds: string[] = Array.isArray(data.proxyIds)
      ? data.proxyIds.filter((id: string) => knownProxies.has(id))
      : [];
    const session = await svc.startLogin(
      data.provider,
      data.label,
      svc.loginProxyConfig(proxyIds),
      proxyIds
    );
    return c.json(svc.publicSession(session));
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

admin.get("/oauth/session/:id", async (c) => {
  const svc = await import("../services/oauthService.js");
  try {
    // Polling a device login is what advances it, so poll on read.
    const session = await svc.pollLogin(c.req.param("id"));
    return c.json(svc.publicSession(session));
  } catch (error: any) {
    return c.json({ error: error.message }, 404);
  }
});

/**
 * Abandon a login the user backed out of.
 *
 * Not merely tidiness: a provider that pins its redirect to a fixed port is
 * served by a listener brouter holds for the length of the login, and that port
 * belongs to the provider's own CLI the rest of the time. Waiting for the
 * session's own expiry would keep it occupied for a quarter of an hour.
 */
admin.delete("/oauth/session/:id", async (c) => {
  const svc = await import("../services/oauthService.js");
  svc.cancelLogin(c.req.param("id"));
  return c.json({ success: true });
});

/**
 * Finish a login whose redirect could not reach this server.
 *
 * Used when brouter runs behind a public domain and the provider's client only
 * accepts a loopback redirect, so the browser lands on the user's own machine.
 * The dashboard shows a paste box and posts whatever they copied here.
 *
 * The pasted value is never logged: it carries an authorization code, and a code
 * is a short-lived credential even though PKCE means it is useless on its own.
 */
admin.post("/oauth/session/:id/complete", async (c) => {
  const svc = await import("../services/oauthService.js");
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const pasted = String(data.url ?? data.code ?? "").trim();
  if (!pasted) {
    return c.json({ error: "Paste the URL you were redirected to." }, 400);
  }

  try {
    const session = await svc.completeManualLogin(c.req.param("id"), pasted);
    // A failed exchange is a session state, not a transport error — the
    // dashboard renders it the same way it renders a failed poll.
    if (session.status === "error") {
      return c.json({ error: session.error || "Sign-in failed" }, 400);
    }
    return c.json(svc.publicSession(session));
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

/** Browser redirect target for PKCE logins. Returns a small HTML page. */
admin.get("/oauth/callback", async (c) => {
  const svc = await import("../services/oauthService.js");
  const state = c.req.query("state");
  const code = c.req.query("code");
  const error = c.req.query("error_description") || c.req.query("error");

  if (error) return c.html(callbackPage(false, error));
  if (!state || !code) return c.html(callbackPage(false, "Missing state or code"));

  try {
    const session = await svc.completeCallback(state, code);
    return c.html(
      session.status === "success"
        ? callbackPage(true, "You can close this tab and return to the dashboard.")
        : callbackPage(false, session.error || "Login failed")
    );
  } catch (err: any) {
    return c.html(callbackPage(false, err.message));
  }
});

// ────────────────────────────────────────────────────────────────────────────────
// Proxies
// ────────────────────────────────────────────────────────────────────────────────

admin.get("/proxies", (c) => c.json(getAllProxies()));

const PROXY_TYPES = ["http", "https", "socks5"] as const;

admin.post("/proxies", async (c) => {
  try {
    const data = await readJson(c);
    if (isBodyError(data)) return c.json({ error: data.__error }, 400);
    if (!data.url) return c.json({ error: "Proxy URL is required" }, 400);

    const url = String(data.url).trim();
    const urlError = validateProxyUrl(url);
    if (urlError) return c.json({ error: urlError }, 400);

    // Validate here rather than letting the CHECK constraint surface as a raw
    // SQLite error.
    const type = data.type ? String(data.type).trim().toLowerCase() : inferProxyType(url);
    if (!PROXY_TYPES.includes(type as any)) {
      return c.json(
        { error: `Unsupported proxy type "${type}". Use one of: ${PROXY_TYPES.join(", ")}.` },
        400
      );
    }

    const proxy = createProxy({
      name: data.name?.trim() || url,
      url,
      type: type as Proxy["type"],
      noProxy: data.noProxy || "",
      isActive: data.isActive !== false,
      strictProxy: data.strictProxy !== false,
      testStatus: "unknown",
      lastTestedAt: null,
      lastEgressIp: null,
      lastError: null,
    });
    return c.json(proxy, 201);
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

function inferProxyType(url: string): Proxy["type"] {
  if (url.startsWith("socks5")) return "socks5";
  if (url.startsWith("https")) return "https";
  return "http";
}

/**
 * Normalise a self-hosted endpoint, or explain why it cannot work.
 *
 * People paste the server root ("http://localhost:11434") or the OpenAI base
 * ("…/v1") far more often than the full chat path, so complete it for them
 * rather than failing with a 404 on the first real request.
 */
/**
 * Check an endpoint URL without completing it with a path.
 *
 * For a provider whose API the registry already knows and whose URL carries
 * account data — Sim's workspace is in the path — appending `/chat/completions`
 * would corrupt the address rather than complete it. Only the shape is checked
 * here, and the URL is kept exactly as given.
 */
function validEndpointUrl(input: string): string | { error: string } {
  const raw = input.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `"${raw}" is not a valid URL.` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: `Endpoint must use http or https, not "${url.protocol.replace(":", "")}".` };
  }
  return raw;
}

/**
 * The wire format a compatible endpoint speaks, from its registry id.
 *
 * Kept beside the normaliser so a new compatible entry cannot exist without a
 * decision here: the URL completion depends on which path the format uses.
 */
function endpointFormatFor(providerId: string): "openai" | "claude" | "openai-responses" {
  const format = getRegistryEntry(providerId)?.transport.format;
  return format === "claude" || format === "openai-responses" ? format : "openai";
}

/** The registry id a compatible endpoint takes when switched to `format`. */
function providerForFormat(format: string): string | null {
  const match = REGISTRY.find((e) => e.compatibleEndpoint === true && e.transport.format === format);
  return match?.id ?? null;
}

/** The path a compatible endpoint's format uses, for URL completion. */
const FORMAT_PATHS = ["/chat/completions", "/messages", "/responses"] as const;

/**
 * Complete a URL for `format`, replacing any other compatible format's path.
 *
 * `normaliseEndpointUrl` only appends when the requested path is absent, which
 * is right for a fresh URL but wrong when switching format: an existing
 * `…/v1/chat/completions` would become `…/v1/chat/completions/responses`. Here
 * the previous format's path is stripped first, so the switch rewrites the URL
 * rather than stacking paths on it.
 */
function normaliseEndpointUrlForFormat(
  input: string,
  format: "openai" | "claude" | "openai-responses"
): string | { error: string } {
  const raw = input.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `"${raw}" is not a valid URL. Try http://localhost:11434/v1` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: `Endpoint must use http or https, not "${url.protocol.replace(":", "")}".` };
  }

  // Drop whichever compatible path the URL carries now, then let the ordinary
  // normaliser append the path for the format being switched to.
  let base = url.pathname.replace(/\/+$/, "");
  for (const suffix of FORMAT_PATHS) {
    if (base.endsWith(suffix)) {
      base = base.slice(0, -suffix.length);
      break;
    }
  }
  return normaliseEndpointUrl(base === "" ? url.origin : url.origin + base, format);
}

function normaliseEndpointUrl(
  input: string,
  format: "openai" | "claude" | "openai-responses" = "openai"
): string | { error: string } {
  const raw = input.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `"${raw}" is not a valid URL. Try http://localhost:11434/v1` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: `Endpoint must use http or https, not "${url.protocol.replace(":", "")}".` };
  }

  let path = url.pathname.replace(/\/+$/, "");
  const endpoint =
    format === "claude" ? "/messages" : format === "openai-responses" ? "/responses" : "/chat/completions";
  if (!path.endsWith(endpoint)) {
    // "" → /v1/chat/completions, "/v1" → /v1/chat/completions
    path = path === "" ? `/v1${endpoint}` : `${path}${endpoint}`;
  }
  url.pathname = path;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Reject a proxy URL that could never connect. Without this the bad value is
 * encrypted, stored, and only fails much later on a real request, where the
 * error surfaces as an unrelated upstream failure.
 */
function validateProxyUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `"${url}" is not a valid URL. Use the form http://host:port or socks5://host:1080.`;
  }
  const scheme = parsed.protocol.replace(":", "");
  if (!["http", "https", "socks5", "socks"].includes(scheme)) {
    return `Unsupported proxy scheme "${scheme}". Use http, https or socks5.`;
  }
  if (!parsed.hostname) return "Proxy URL is missing a host.";
  return null;
}

admin.patch("/proxies/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const { getProxyById } = await import("../store/repos.js");
    const existing = getProxyById(id);
    if (!existing) return c.json({ error: "Proxy not found" }, 404);

    const data = await readJson(c);
    if (isBodyError(data)) return c.json({ error: data.__error }, 400);

    /**
     * Built field by field rather than forwarded whole. Passing the raw body to
     * updateProxy skipped every check POST applies, so an unreachable URL or a
     * type the CHECK constraint rejects could only be introduced by editing —
     * the first surfacing much later as an unrelated upstream failure, the
     * second as a raw SQLite error.
     */
    const patch: Partial<Proxy> = {};

    if (typeof data.name === "string") patch.name = data.name.trim() || existing.name;

    if (data.url !== undefined) {
      const url = String(data.url).trim();
      const urlError = validateProxyUrl(url);
      if (urlError) return c.json({ error: urlError }, 400);
      patch.url = url;
    }

    if (data.type !== undefined) {
      const type = String(data.type).trim().toLowerCase();
      if (!PROXY_TYPES.includes(type as any)) {
        return c.json(
          { error: `Unsupported proxy type "${type}". Use one of: ${PROXY_TYPES.join(", ")}.` },
          400
        );
      }
      patch.type = type as Proxy["type"];
    } else if (patch.url) {
      // A new URL with no explicit type: infer it, or a socks5 URL keeps sending
      // traffic through an HTTP agent.
      patch.type = inferProxyType(patch.url);
    }

    if (typeof data.noProxy === "string") patch.noProxy = data.noProxy;
    if (typeof data.isActive === "boolean") patch.isActive = data.isActive;
    if (typeof data.strictProxy === "boolean") patch.strictProxy = data.strictProxy;

    // A different endpoint means the recorded egress IP and test verdict describe
    // something else entirely; keeping them would show a green tick for a proxy
    // that has never been reached.
    if (patch.url && patch.url !== existing.url) {
      patch.testStatus = "unknown";
      patch.lastTestedAt = null;
      patch.lastEgressIp = null;
      patch.lastError = null;
      closeDispatcher(existing.url);
    }

    const proxy = updateProxy(id, patch);
    if (!proxy) return c.json({ error: "Proxy not found" }, 404);
    return c.json(proxy);
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

admin.delete("/proxies/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const { getProxyById } = await import("../store/repos.js");
    const existing = getProxyById(id);

    if (!deleteProxy(id)) {
      return c.json({ error: "Proxy not found" }, 404);
    }
    // Release its sockets now rather than leaving the agent cached until eviction.
    if (existing) closeDispatcher(existing.url);
    return c.json({ success: true });
  } catch (error: any) {
    if (error.message.includes("used by")) return c.json({ error: error.message }, 409);
    return c.json({ error: error.message }, 400);
  }
});

admin.post("/proxies/:id/test", async (c) => {
  try {
    const id = c.req.param("id");
    const { getProxyById } = await import("../store/repos.js");
    const { testProxy } = await import("../net/proxyTest.js");

    const proxy = getProxyById(id);
    if (!proxy) return c.json({ error: "Proxy not found" }, 404);

    const result = await testProxy(proxy);
    const updated = updateProxy(id, {
      testStatus: result.success ? "ok" : "fail",
      lastTestedAt: new Date().toISOString(),
      lastEgressIp: result.egressIp,
      /**
       * `result.error` already carries the upstream half when the egress check
       * passed and a host was unreachable ("Egress works (1.2.3.4), but this
       * proxy cannot reach api.example.com — …"), so it is the right value to
       * store as-is; the fallback covers a result that predates `upstreams`.
       */
      lastError: result.error ?? (result.upstreams ?? []).find((u) => !u.ok)?.error ?? null,
    });

    return c.json({ ...result, proxy: updated });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// ────────────────────────────────────────────────────────────────────────────────
// Combos
// ────────────────────────────────────────────────────────────────────────────────

admin.get("/combos", (c) => c.json(getAllCombos()));

/**
 * Recent per-combo activity for the Combos tab sparkline.
 *
 * Kept apart from `/combos` so the list stays a cheap read of stored rows: the
 * activity is a heavier scan of the usage log, and the dashboard fetches it once
 * per render alongside the list rather than folding it into every row.
 */
admin.get("/combos/activity", (c) => c.json(getComboActivity(24)));

/**
 * A free model prefix for a new endpoint, and the prefixes already taken.
 *
 * The suggestion is only a starting point — the form shows it in an editable
 * field — but it saves the user inventing one and, more usefully, it cannot
 * collide. The taken list is returned too so the form can say *why* a typed
 * value is rejected instead of only failing at submit.
 */
admin.get("/endpoint-prefix", (c) => {
  const name = c.req.query("name") ?? "";
  /**
   * The prefix is suggested from the endpoint type so a new Responses or
   * Anthropic-compatible endpoint starts from that family's own name rather than
   * the OpenAI one.
   */
  const requested = c.req.query("provider");
  const providerId = needsOwnPrefix(requested ?? "") ? requested! : "custom";
  const used = assignedPrefixes(getAllConnections());
  return c.json({
    suggested: suggestPrefix(name, providerId, used),
    taken: [...used].sort(),
  });
});

/**
 * Every model id that can go into a combo, grouped by provider.
 *
 * Grouped by *provider*, not by connection. A combo member is written
 * `alias/model-id` and carries no connection, so two accounts of the same
 * provider offer exactly the same choices — listing one row per account showed
 * every model twice (or five times, on someone with five Grok keys) and made a
 * picker that is already long twice as long, with no way to tell which duplicate
 * was the "right" one. The connection a request eventually lands on is the
 * balancer's decision, not the combo's.
 *
 * Self-hosted endpoints are the exception the key accounts for: two
 * "openai-compatible" connections are two different servers with different
 * catalogues, and their models must not be merged into one group. Their identity
 * is the pair (provider, baseUrl), which is the same key the dashboard's
 * connection list groups by.
 */
admin.get("/combos/available-models", (c) => {
  const groups = new Map<
    string,
    {
      provider: string;
      providerAlias: string;
      providerName: string;
      connectionLabel: string;
      connectionId: string;
      models: Map<string, { value: string; id: string; name: string; ok?: boolean; lastTest?: ModelTestResult }>;
    }
  >();

  for (const conn of getAllConnections()) {
    if (!conn.enabled) continue;
    const entry = getRegistryEntry(conn.provider);
    if (!entry) continue;

    // A model switched off will not be routed to, so offering it here would
    // only build a combo with a dead member in it.
    const models = conn.models.length > 0 ? enabledModels(conn.models) : entry.models;

    // The endpoint is part of the identity only where the endpoint *is* the
    // provider — see the doc comment above.
    const endpointScoped = needsOwnPrefix(conn.provider);
    const key = `${entry.id} ${endpointScoped ? conn.baseUrl || "" : ""}`;
    /** The prefix these models are addressed under, per endpoint. */
    const prefix = prefixFor(conn);
    const group = groups.get(key) ?? {
      provider: entry.id,
      providerAlias: prefix,
      /**
       * A named endpoint is its own heading; otherwise the provider's name is.
       * That is the whole point of the name — several compatible endpoints under
       * one registry entry would otherwise all read "OpenAI-compatible".
       */
      providerName: (endpointScoped && conn.endpointName) || entry.display.name,
      connectionLabel: conn.label,
      connectionId: conn.id,
      models: new Map(),
    };

    for (const model of models) {
      const value = `${prefix}/${model.id}`;
      // First account wins, so a model two accounts both serve appears once.
      if (group.models.has(value)) continue;
      const test = sanitiseModelTest(model.lastTest);
      group.models.set(value, { value, id: model.id, name: model.name, ok: model.lastTest?.ok, lastTest: test });
    }
    groups.set(key, group);
  }

  return c.json(
    [...groups.values()].map((group) => ({
      connectionId: group.connectionId,
      connectionLabel: group.connectionLabel,
      provider: group.provider,
      providerAlias: group.providerAlias,
      providerName: group.providerName,
      models: [...group.models.values()],
    }))
  );
});

/**
 * A combo member must name a provider that actually exists — otherwise the
 * mistake only surfaces as a runtime error on the first request that uses it.
 *
 * The first segment is a registry alias (`oai/gpt-4o`), a registry id
 * (`openai/gpt-4o`), or — since compatible endpoints were given prefixes of
 * their own — that endpoint's prefix (`layerx1/lx1-glm-5.3-flash`). Only the
 * registry was consulted at first, so every prefixed member was refused as an
 * "Unknown provider" even though the picker had just offered it.
 */
function validateComboMember(model: unknown): string | null {
  if (typeof model !== "string" || !model.includes("/")) {
    return `Invalid model entry: ${model}. Expected "provider/model".`;
  }

  const slash = model.indexOf("/");
  const alias = model.slice(0, slash);
  const modelId = model.slice(slash + 1);

  if (!modelId) return `Missing model id in "${model}".`;
  // Combos are written with the alias ("oai/gpt-4o"), but the id is valid too.
  if (resolveProviderKey(alias)) return null;

  /**
   * Not a registry name — then it has to be one of the endpoint prefixes.
   *
   * And the model has to be one that endpoint serves, when it advertises a
   * catalogue at all. A prefix narrows the request to a single server, so a
   * model it does not list can only fail at request time; saying so while the
   * combo is being built is the point of validating here. An unscanned
   * endpoint stays acceptable, since nothing can prove it lacks the model.
   */
  const matches = getAllConnections().filter((conn) => prefixFor(conn) === alias);
  if (matches.length === 0) {
    return `Unknown provider "${alias}" in "${model}".`;
  }
  const served = matches.some(
    (conn) => conn.models.length === 0 || servesModel(conn.models, modelId)
  );
  if (!served) {
    return `Endpoint "${alias}" does not serve "${modelId}". Check its model list, or rescan this endpoint.`;
  }
  return null;
}

/**
 * Re-point stored weights at the models they were set for, after the model list
 * has been reordered.
 *
 * `weights` is index-aligned with `models` (see `Combo` in types.ts), so a
 * reorder silently re-attaches every weight to whatever model now sits at that
 * index. That is not a cosmetic mix-up: a weight is a share of traffic, so
 * moving the cheap model to the front could hand it the paid account's 10×
 * share — the exact thing the user was trying to avoid. Nothing enforced the
 * pairing before, and the dashboard now lets the list be reordered, so this
 * runs whenever the order changes without new weights being supplied.
 *
 * Matched by model value, not by position, which is what makes it survive both
 * a reorder and an addition; a model with no prior weight defaults to 1, the
 * same default a freshly added one gets everywhere else. Duplicate members are
 * matched in order, so a list that repeats a model keeps each repeat's weight.
 */
function realignWeights(
  previousModels: string[],
  previousWeights: (number | null)[] | undefined,
  nextModels: string[],
  missing: number | null = 1
): (number | null)[] | undefined {
  if (!previousWeights) return previousWeights;

  const remaining = previousModels.map((model, index) => ({
    model,
    weight: previousWeights[index],
  }));

  return nextModels.map((model) => {
    const at = remaining.findIndex((entry) => entry.model === model);
    if (at === -1) return missing;
    const [entry] = remaining.splice(at, 1);
    // `??` only in the weights case; a cost of `null` is a real "unknown" and
    // must survive the reorder rather than being turned into a number.
    return entry.weight ?? missing;
  });
}

function validateCombo(data: any, existing?: any): string | null {
  const strategy = data.strategy ?? existing?.strategy;
  if (!STRATEGIES.includes(strategy)) {
    return `Strategy must be one of: ${STRATEGIES.join(", ")}`;
  }

  const models: string[] = data.models ?? existing?.models ?? [];
  if (!Array.isArray(models) || models.length === 0) {
    return "Pick at least one model for the combo";
  }
  for (const model of models) {
    const invalid = validateComboMember(model);
    if (invalid) return invalid;
  }

  if (strategy === "fusion") {
    const judge = data.judgeModel ?? existing?.judgeModel;
    if (!judge) return "Fusion needs a judge model";
    if (models.length < 2) return "Fusion needs at least two panel models";
    const badJudge = validateComboMember(judge);
    if (badJudge) return `Judge model: ${badJudge}`;
  }

  const weights = data.weights ?? existing?.weights;
  if (strategy === "weighted" && weights) {
    if (!Array.isArray(weights) || weights.length !== models.length) {
      return "Provide one weight per model";
    }
    if (weights.some((w: any) => typeof w !== "number" || w <= 0)) {
      return "Weights must be positive numbers";
    }
  }

  /**
   * Costs are optional for the cheapest strategy — a combo with none still
   * routes (all members unpriced, so it behaves like fallback). When they are
   * supplied they must line up with the members, and a cost is a relative
   * figure so any number from 0 up is valid; a missing one on a member is
   * allowed (that member simply sorts last).
   */
  const costs = data.costs ?? existing?.costs;
  if (strategy === "cheapest" && costs) {
    if (!Array.isArray(costs) || costs.length !== models.length) {
      return "Provide one cost per model";
    }
    if (costs.some((c: any) => c !== null && (typeof c !== "number" || c < 0))) {
      return "Costs must be non-negative numbers";
    }
  }

  return null;
}

admin.post("/combos", async (c) => {
  try {
    const data = await readJson(c);
    if (isBodyError(data)) return c.json({ error: data.__error }, 400);

    const name = String(data.name ?? "").trim();
    if (!/^[a-zA-Z0-9._:-]{1,48}$/.test(name)) {
      return c.json(
        { error: "Name may only use letters, numbers, dot, dash, colon and underscore (max 48)" },
        400
      );
    }
    if (getComboByName(name)) {
      return c.json({ error: `A combo named '${name}' already exists` }, 409);
    }

    const invalid = validateCombo(data);
    if (invalid) return c.json({ error: invalid }, 400);

    const combo = createCombo({
      name,
      strategy: data.strategy,
      models: data.models,
      judgeModel: data.judgeModel || undefined,
      stickyLimit: clampNumber(data.stickyLimit, 1, 1, 100),
      tuning: data.tuning,
      weights: data.strategy === "weighted" ? data.weights : undefined,
      costs: data.strategy === "cheapest" ? data.costs : undefined,
      description: data.description?.trim() || undefined,
    });

    return c.json(combo, 201);
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

admin.patch("/combos/:name", async (c) => {
  try {
    const name = c.req.param("name");
    const existing = getComboByName(name);
    if (!existing) return c.json({ error: "Combo not found" }, 404);

    const data = await readJson(c);
    if (isBodyError(data)) return c.json({ error: data.__error }, 400);

    /**
     * Keep any stored weights attached to their own models before anything else
     * reads them.
     *
     * Done here rather than at the write below because `validateCombo` checks
     * that `weights` and `models` are the same length, and the caller did not
     * send weights at all in this case — it sent a reordered `models` and left
     * the rest alone. Re-pointing first means the validation sees the array
     * that will actually be stored, and a client that only reordered models is
     * not failed for a mismatch it did not cause. Callers that *do* send
     * weights are left untouched: their array already names its own models.
     */
    const reordered = Array.isArray(data.models) && data.weights === undefined;
    if (reordered) {
      data.weights = realignWeights(existing.models, existing.weights, data.models);
    }
    // The same index-alignment problem applies to costs: a reorder would
    // otherwise re-attach every cost to whatever model sits at that index, so a
    // cheap model moved to the front could inherit the expensive one's cost rank.
    if (Array.isArray(data.models) && data.costs === undefined) {
      data.costs = realignWeights(existing.models, existing.costs, data.models, null);
    }

    const invalid = validateCombo(data, existing);
    if (invalid) return c.json({ error: invalid }, 400);

    /**
     * A combo name is the model id clients send, so renaming has to follow the
     * same rules as creating one. Omitting `name` keeps the current one.
     */
    let nextName = existing.name;
    if (data.name !== undefined) {
      nextName = String(data.name).trim();
      if (!/^[a-zA-Z0-9._:-]{1,48}$/.test(nextName)) {
        return c.json(
          { error: "Name may only use letters, numbers, dot, dash, colon and underscore (max 48)" },
          400
        );
      }
      if (nextName !== existing.name && getComboByName(nextName)) {
        return c.json({ error: `A combo named '${nextName}' already exists` }, 409);
      }
    }

    const combo = updateCombo(name, {
      name: nextName,
      strategy: data.strategy ?? existing.strategy,
      models: data.models ?? existing.models,
      judgeModel: data.judgeModel ?? existing.judgeModel,
      stickyLimit: clampNumber(data.stickyLimit, existing.stickyLimit || 1, 1, 100),
      tuning: data.tuning ?? existing.tuning,
      weights: data.weights ?? existing.weights,
      costs: data.costs ?? existing.costs,
      description: data.description ?? existing.description,
    });

    // An edit — a reorder, an added or removed member — is the operator setting
    // the order they want the combo to run in. Drop any remembered "out of pass"
    // demotion for it, or a member demoted before the edit keeps hiding that new
    // order until the window lapses. Both the old and new name: a rename moves
    // the memory key with it.
    forgetComboExhausted(name);
    if (nextName !== name) forgetComboExhausted(nextName);

    return c.json(combo);
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

admin.delete("/combos/:name", (c) => {
  if (!deleteCombo(c.req.param("name"))) {
    return c.json({ error: "Combo not found" }, 404);
  }
  return c.json({ success: true });
});

// ────────────────────────────────────────────────────────────────────────────────
// API Keys
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Pull the optional policy fields out of a request body, forwarding only the
 * ones actually present so a PATCH that omits a field leaves it unchanged. The
 * store re-normalises each value, so this only has to decide presence, not
 * validity — an empty-string expiry or a zero limit both mean "clear it".
 */
function readKeyPolicy(data: Record<string, any>): ApiKeyPolicy {
  const policy: ApiKeyPolicy = {};
  if ("expiresAt" in data) policy.expiresAt = data.expiresAt ?? null;
  if ("allowedModels" in data) policy.allowedModels = data.allowedModels;
  if ("allowedCombos" in data) policy.allowedCombos = data.allowedCombos;
  if ("requestLimit" in data) policy.requestLimit = data.requestLimit ?? null;
  if ("tokenLimit" in data) policy.tokenLimit = data.tokenLimit ?? null;
  if ("rpmLimit" in data) policy.rpmLimit = data.rpmLimit ?? null;
  if ("spendLimitMicros" in data) policy.spendLimitMicros = data.spendLimitMicros ?? null;
  return policy;
}

admin.get("/keys", (c) => {
  // keyHash is a secret-equivalent lookup value; keep it server side. Each key
  // also carries its owner (email/display name) so the list says which portal
  // account a key belongs to — an operator key has no owner and reads as such.
  const users = new Map(getAllUsers().map((u) => [u.id, u]));
  return c.json(
    getAllApiKeys().map(({ keyHash, ...rest }) => {
      const owner = rest.userId ? users.get(rest.userId) : null;
      return {
        ...rest,
        ownerEmail: owner?.email ?? null,
        ownerName: owner?.displayName ?? null,
      };
    })
  );
});

admin.post("/keys", async (c) => {
  try {
    // A key can be created with no body at all, so a parse failure just means
    // "use the default label" rather than an error.
    const data = await c.req.json().catch(() => ({}) as Record<string, any>);
    const { key, apiKey } = createApiKey(data?.label?.trim() || "Default key", readKeyPolicy(data));
    const { keyHash, ...safe } = apiKey;
    // `key` is returned exactly once — it is only stored hashed.
    return c.json({ key, apiKey: safe }, 201);
  } catch (error: any) {
    return c.json({ error: error.message }, 400);
  }
});

admin.patch("/keys/:id", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const updated = updateApiKey(c.req.param("id"), {
    ...(typeof data.label === "string" ? { label: data.label.trim() } : {}),
    ...(typeof data.enabled === "boolean" ? { enabled: data.enabled } : {}),
    ...readKeyPolicy(data),
  });
  if (!updated) return c.json({ error: "API key not found" }, 404);
  const { keyHash, ...safe } = updated;
  return c.json(safe);
});

admin.post("/keys/:id/rotate", (c) => {
  const rotated = rotateApiKey(c.req.param("id"));
  if (!rotated) return c.json({ error: "API key not found" }, 404);
  const { keyHash, ...safe } = rotated.apiKey;
  // The replacement secret is intentionally revealed once, just like POST /keys.
  return c.json({ key: rotated.key, apiKey: safe });
});

admin.delete("/keys/:id", (c) => {
  if (!deleteApiKey(c.req.param("id"))) {
    return c.json({ error: "API key not found" }, 404);
  }
  return c.json({ success: true });
});

// ────────────────────────────────────────────────────────────────────────────────
// Usage
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Read a positive integer query parameter.
 *
 * A negative LIMIT means *unlimited* in SQLite, so `?limit=-1` on an endpoint
 * that clamps only the upper bound dumps the entire log in one response. Both
 * ends have to be clamped.
 */
function positiveQuery(raw: string | undefined, fallback: number, max: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1) return fallback;
  return Math.min(max, Math.floor(num));
}

admin.get("/usage", (c) => {
  return c.json(getUsageLogs(positiveQuery(c.req.query("limit"), 100, 1000)));
});

admin.get("/usage/summary", (c) => {
  return c.json(getUsageSummary(positiveQuery(c.req.query("hours"), 24 * 7, 24 * 90)));
});

/**
 * The accounts behind one client IP, for the "Shared IPs" drill-down. Same
 * window selector as the summary, so the counts line up with the row clicked.
 * The IP is taken from the path; an invalid one just returns an empty list.
 */
admin.get("/usage/ip/:ip", (c) => {
  const ip = c.req.param("ip");
  const hours = positiveQuery(c.req.query("hours"), 24 * 7, 24 * 90);
  return c.json({ ip, accounts: getAccountsForIp(ip, hours) });
});

admin.delete("/usage", (c) => c.json({ deleted: clearUsageLogs() }));

/**
 * Live traffic for the Usage tab's animation: a small ring of the most recent
 * request events, plus in-flight and rate counts.
 *
 * `since` is the previous poll's `cursor`, so a poller receives only events it
 * has not drawn yet instead of the whole ring every couple of seconds.
 */
admin.get("/usage/live", (c) => {
  const sinceParam = c.req.query("since");
  const since = sinceParam !== undefined ? Number(sinceParam) : undefined;
  return c.json(getLiveTraffic(Number.isFinite(since as number) ? (since as number) : undefined));
});

/** One-shot overview for the dashboard header. */
admin.get("/stats", (c) => {
  const connections = getAllConnections();
  const now = Date.now();

  // "Live" means a request could actually be routed to it right now, which is
  // the same test the connection pool applies.
  const isLive = (x: Connection) =>
    x.enabled &&
    Object.keys(x.credentials ?? {}).length > 0 &&
    !(x.cooldownUntil && new Date(x.cooldownUntil).getTime() > now);

  return c.json({
    connections: {
      total: connections.length,
      enabled: connections.filter((x) => x.enabled).length,
      live: connections.filter(isLive).length,
      cooling: connections.filter(
        (x) => x.cooldownUntil && new Date(x.cooldownUntil).getTime() > now
      ).length,
      failing: connections.filter((x) => x.stats.consecutiveFailures > 0).length,
      unusable: connections.filter(
        (x) => x.enabled && Object.keys(x.credentials ?? {}).length === 0
      ).length,
    },
    combos: getAllCombos().length,
    proxies: getAllProxies().length,
    keys: getAllApiKeys().filter((k) => k.enabled).length,
    usage: getUsageSummary(24).totals,
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// Combo catalogue (what portal users can see and buy)
// ────────────────────────────────────────────────────────────────────────────────

/** Publicly shaped catalogue row: prices in USD, plus whether the combo still exists. */
function catalogView(e: ReturnType<typeof getAllCatalog>[number]) {
  return {
    comboName: e.comboName,
    title: e.title,
    description: e.description,
    visibility: e.visibility,
    access: e.access,
    priceInputPerMTokensUsd: microsToUsd(e.priceInputPerMTokensMicros),
    priceOutputPerMTokensUsd: microsToUsd(e.priceOutputPerMTokensMicros),
    // Null when no override is set, which tells the form to show the upstream
    // convention (read = input/10, write = input*1.25) rather than a price.
    priceCacheReadPerMTokensUsd:
      e.priceCacheReadPerMTokensMicros === null ? null : microsToUsd(e.priceCacheReadPerMTokensMicros),
    priceCacheWritePerMTokensUsd:
      e.priceCacheWritePerMTokensMicros === null ? null : microsToUsd(e.priceCacheWritePerMTokensMicros),
    priceInputPerMTokensMicros: e.priceInputPerMTokensMicros,
    priceOutputPerMTokensMicros: e.priceOutputPerMTokensMicros,
    // Active-time budget, shaped for the form (hours/minutes) plus what is left,
    // so the card and the edit modal both read from one place.
    timeBudgetHours:
      e.timeBudgetSecs === null || e.timeBudgetSecs <= 0 ? null : Math.round((e.timeBudgetSecs / 3600) * 100) / 100,
    idleTimeoutMins: Math.round((e.idleTimeoutSecs / 60) * 100) / 100,
    // 0 means "no combo-specific limit" (the platform default applies). Shown
    // as-is so the form can round-trip the exact stored value.
    rpmLimit: e.rpmLimit,
    tpmLimit: e.tpmLimit,
    activeTimeSecs: e.activeTimeSecs,
    budgetRemainingPct:
      e.timeBudgetSecs && e.timeBudgetSecs > 0
        ? Math.max(0, Math.round(((e.timeBudgetSecs - e.activeTimeSecs) / e.timeBudgetSecs) * 100))
        : null,
    budgetExhausted: e.timeBudgetSecs !== null && e.timeBudgetSecs > 0 && e.activeTimeSecs >= e.timeBudgetSecs,
    enabled: e.enabled,
    comboExists: getComboByName(e.comboName) !== null,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

admin.get("/catalog", (c) => c.json(getAllCatalog().map(catalogView)));

/**
 * Publish or update a combo in the storefront.
 *
 * The combo must already exist in `combos` — the catalogue is a projection, not a
 * place to invent routing. Prices are accepted as USD per million tokens (what
 * the admin form shows) and stored as micro-USD.
 */
admin.put("/catalog/:combo", async (c) => {
  const comboName = c.req.param("combo");
  if (!getComboByName(comboName)) {
    return c.json({ error: `No combo named '${comboName}'. Create the combo first, then publish it.` }, 404);
  }

  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const access = data.access === "paid" ? "paid" : data.access === "free" ? "free" : undefined;
  const visibility = data.visibility === "hidden" ? "hidden" : data.visibility === "public" ? "public" : undefined;

  const entry = upsertCatalogEntry(comboName, {
    title: typeof data.title === "string" ? data.title.trim() : undefined,
    description: typeof data.description === "string" ? data.description.trim() : undefined,
    access,
    visibility,
    enabled: typeof data.enabled === "boolean" ? data.enabled : undefined,
    priceInputPerMTokensMicros:
      data.priceInputPerMTokensUsd !== undefined ? usdToMicros(Number(data.priceInputPerMTokensUsd)) : undefined,
    priceOutputPerMTokensMicros:
      data.priceOutputPerMTokensUsd !== undefined ? usdToMicros(Number(data.priceOutputPerMTokensUsd)) : undefined,
    // `null` clears the override so the upstream convention applies again; a
    // missing field keeps whatever is stored. The form sends null for a blank.
    priceCacheReadPerMTokensMicros:
      data.priceCacheReadPerMTokensUsd === null
        ? null
        : data.priceCacheReadPerMTokensUsd !== undefined
          ? usdToMicros(Number(data.priceCacheReadPerMTokensUsd))
          : undefined,
    priceCacheWritePerMTokensMicros:
      data.priceCacheWritePerMTokensUsd === null
        ? null
        : data.priceCacheWritePerMTokensUsd !== undefined
          ? usdToMicros(Number(data.priceCacheWritePerMTokensUsd))
          : undefined,
    // Hours in the form; seconds in the store. `null` clears the budget back to
    // unlimited, a number sets it, a missing field keeps what is stored.
    timeBudgetSecs:
      data.timeBudgetHours === null
        ? null
        : data.timeBudgetHours !== undefined
          ? Math.round(Number(data.timeBudgetHours) * 3600)
          : undefined,
    idleTimeoutSecs:
      data.idleTimeoutMins !== undefined ? Math.max(1, Math.round(Number(data.idleTimeoutMins) * 60)) : undefined,
    // Per-combo rate ceilings. 0 (or a blank field) means "no combo-specific
    // limit" — the platform default applies; a positive whole number caps it.
    rpmLimit: data.rpmLimit !== undefined ? Math.max(0, Math.round(Number(data.rpmLimit) || 0)) : undefined,
    tpmLimit: data.tpmLimit !== undefined ? Math.max(0, Math.round(Number(data.tpmLimit) || 0)) : undefined,
  });
  return c.json(catalogView(entry));
});

admin.delete("/catalog/:combo", (c) => {
  if (!deleteCatalogEntry(c.req.param("combo"))) {
    return c.json({ error: "Catalogue entry not found" }, 404);
  }
  return c.json({ success: true });
});

/**
 * Reset a combo's active-time accumulator to zero (admin action).
 *
 * A spent budget auto-hides the entry; resetting the counter is the way to give
 * it a fresh budget. Visibility is left as-is — if the auto-hide flipped it to
 * hidden, the admin re-publishes through the normal edit form after resetting.
 */
admin.post("/catalog/:combo/reset-budget", (c) => {
  const comboName = c.req.param("combo");
  if (!getCatalogEntry(comboName)) {
    return c.json({ error: "Catalogue entry not found" }, 404);
  }
  resetTimeBudget(comboName);
  return c.json({ success: true, activeTimeSecs: 0 });
});

// ────────────────────────────────────────────────────────────────────────────────
// Portal users
// ────────────────────────────────────────────────────────────────────────────────

function userView(u: ReturnType<typeof getAllUsers>[number]) {
  const wallet = getWallet(u.id);
  const credit = getCreditBreakdown(u.id);
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    role: u.role,
    disabled: u.disabled,
    hasPassword: u.hasPassword,
    balanceUsd: microsToUsd(wallet.balanceMicros),
    balanceMicros: wallet.balanceMicros,
    /**
     * Where the balance came from, in USD: how much each source has ever credited
     * (`*EverUsd`) and each source's share of the current balance (`*RemainingUsd`,
     * which sum to the balance). Lets the admin list show signup vs referral vs
     * add-funds rather than one opaque total.
     */
    credit: {
      signupEverUsd: microsToUsd(credit.signupEverMicros),
      referralEverUsd: microsToUsd(credit.referralEverMicros),
      addFundsEverUsd: microsToUsd(credit.addFundsEverMicros),
      signupRemainingUsd: microsToUsd(credit.signupRemainingMicros),
      referralRemainingUsd: microsToUsd(credit.referralRemainingMicros),
      addFundsRemainingUsd: microsToUsd(credit.addFundsRemainingMicros),
    },
    /** Whether this account signed up through someone's referral link. */
    referred: Boolean(u.referredBy),
    /**
     * Whether the address is on the disposable/throwaway list, so the Users tab
     * can filter to the accounts a spam wave tends to leave behind and act on
     * them in one go.
     */
    disposable: u.email ? isDisposableEmail(u.email, blockedEmailDomains()) : false,
    createdAt: u.createdAt,
  };
}

admin.get("/users", (c) => c.json(getAllUsers().map(userView)));

/**
 * One account's full detail, for the Users tab's detail modal.
 *
 * Everything here is data the operator already holds and needs to support the
 * account: where the money came from and where it went, how much of the free
 * allowance was used and from which source it was granted, which keys exist,
 * and lifetime request/token totals. No prompt or completion text appears —
 * the gateway never stores it (see the privacy policy, §3) — so this view
 * cannot leak anything beyond account and usage metadata the policy already
 * lists as collected.
 */
admin.get("/users/:id", (c) => {
  const user = getUserById(c.req.param("id"));
  if (!user) return c.json({ error: "User not found" }, 404);
  const referral = getReferralStats(user.id);

  /**
   * Free-token allowance: used and granted, broken down by source.
   *
   * `gift` is the running total of tokens granted through gift codes; the
   * `giftCodes` list shows the individual codes behind it so an operator can
   * see which code granted what. The operator's cap comes from Settings, and
   * the enforced limit is cap + gift (matching the gateway's check). `limit`
   * is null when no cap is set and no gift tokens exist — i.e. unlimited.
   */
  const budget = freeTokenBudget();
  const period = budget?.period ?? "lifetime";
  const giftTokens = getUserGiftTokens(user.id);
  // What the gateway actually adds today: earned tokens still unspent and unexpired.
  const earnedTokens = getEarnedTokenBalance(user.id);
  const giftCodes = getUserGiftRedemptions(user.id, 50).filter((r) => r.kind === "tokens");
  const freeLimit = budget ? budget.limit + earnedTokens : earnedTokens > 0 ? earnedTokens : null;

  const keys = getApiKeysByUser(user.id).map(({ keyHash, ...k }) => ({
    id: k.id,
    label: k.label,
    keyPreview: k.keyPreview,
    enabled: k.enabled,
    requestCount: k.requestCount,
    tokensUsed: k.tokensUsed,
    spendUsd: microsToUsd(k.spendMicros ?? 0),
    lastUsedAt: k.lastUsedAt,
    createdAt: k.createdAt,
    expiresAt: k.expiresAt,
  }));

  // Lifetime figures: the request count the row already knows, plus a token
  // total summed from the frozen usage rows rather than re-pricing history.
  const lifetime = getUserUsage(user.id, 24 * 365 * 20);

  return c.json({
    ...userView(user),
    transactions: getTransactions(user.id, 50),
    referral: {
      code: referral.code,
      count: referral.count,
      earnedUsd: microsToUsd(referral.earnedMicros),
    },
    freeTokens: {
      period,
      cap: budget ? budget.limit : null,
      gift: giftTokens,
      // Unspent, unexpired earned tokens — the figure the daily ceiling uses.
      earned: earnedTokens,
      earnedExpiryDays: getSettings().earnedTokenExpiryDays,
      limit: freeLimit,
      used: getUserFreeTokensUsed(user.id, freeTokenWindowStart(period)),
      usedLifetime: getUserFreeTokensUsed(user.id, null),
      giftCodes,
    },
    keys,
    lifetime: {
      requests: lifetime.requests,
      failures: lifetime.failures,
      promptTokens: lifetime.promptTokens,
      completionTokens: lifetime.completionTokens,
      cacheReadTokens: lifetime.cacheReadTokens,
      cacheWriteTokens: lifetime.cacheWriteTokens,
      spendUsd: microsToUsd(lifetime.spendMicros),
      cacheSavedUsd: microsToUsd(lifetime.cacheSavedMicros),
    },
  });
});

/**
 * Email an account that it has just been suspended, best-effort.
 *
 * Skipped silently when the user has no email (OAuth-only with no address) or
 * SMTP is unconfigured — a notice that cannot be delivered must never fail or
 * slow the admin action that disabled the account. The support address (or the
 * SMTP From as a fallback) is offered as the appeal contact, so the recipient can
 * contest a false positive.
 */
async function notifyDisabled(user: User): Promise<boolean> {
  if (!user.email || !isEmailConfigured()) return false;
  try {
    return await sendAccountDisabled(user.email, resolvedSmtp().support, user.locale);
  } catch (error: any) {
    console.warn(`[mail] suspension notice to ${user.email} failed: ${error.message}`);
    return false;
  }
}

admin.patch("/users/:id", async (c) => {
  const id = c.req.param("id");
  const user = getUserById(id);
  if (!user) return c.json({ error: "User not found" }, 404);

  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  // Never let the last active admin be demoted or disabled — it would lock the
  // operator out of their own management surface.
  const wouldRemoveAdmin =
    (data.role === "user" || data.disabled === true) && user.role === "admin";
  if (wouldRemoveAdmin && countAdmins() <= 1) {
    return c.json({ error: "Cannot demote or disable the last admin." }, 400);
  }

  const patch: { displayName?: string; role?: "user" | "admin"; disabled?: boolean } = {};
  if (typeof data.displayName === "string") patch.displayName = data.displayName;
  if (data.role === "user" || data.role === "admin") patch.role = data.role;
  if (typeof data.disabled === "boolean") patch.disabled = data.disabled;

  const updated = updateUser(id, patch);
  // Notify only on a fresh disable (enabled → disabled), never on a re-disable of
  // an already-suspended account, so the notice is sent exactly once per action.
  if (!user.disabled && patch.disabled === true) await notifyDisabled(updated!);
  return c.json(userView(updated!));
});

/**
 * Manual credit top-up or adjustment (phase-1 billing).
 *
 * `amountUsd` may be negative to claw back credit. Every change flows through the
 * ledger, so a gateway-posted top-up (see `creditPaymentOrder`) is the same
 * operation with a different `ref`.
 */
admin.post("/users/:id/credit", async (c) => {
  const id = c.req.param("id");
  const user = getUserById(id);
  if (!user) return c.json({ error: "User not found" }, 404);

  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const amountUsd = Number(data.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd === 0) {
    return c.json({ error: "'amountUsd' must be a non-zero number" }, 400);
  }
  const ref = typeof data.note === "string" && data.note.trim() ? data.note.trim() : "admin";
  // A positive grant is a top-up and earns the deposit bonus; a claw-back is an
  // adjustment and never does. Bonuses skip when the request opts out.
  const balance =
    amountUsd >= 0 && data.noBonus !== true
      ? creditTopupWithBonus(id, usdToMicros(amountUsd), ref)
      : adjustWallet(id, usdToMicros(amountUsd), amountUsd >= 0 ? "topup" : "adjustment", ref);
  return c.json({ balanceMicros: balance, balanceUsd: microsToUsd(balance) });
});

/**
 * Bulk account operations, so an operator can clear a spam wave without
 * clicking through it one row at a time.
 *
 * Three routes, all admin-gated by the router's middleware above:
 *  - bulk-disable: flip `disabled=1` on a list of ids (reversible; a disabled
 *    account cannot sign in or call the gateway, but its data stays).
 *  - bulk-delete: remove accounts and everything keyed to them (irreversible).
 *  - purge-spam: find and act on accounts matching a spam signature, with a
 *    dry-run so the operator sees the list before deleting anything.
 *
 * Every route protects the last remaining admin, so a wide selection can never
 * lock the operator out of their own console.
 */

/** Parse a `ids` array from a body into a clean, de-duplicated string list. */
function parseIdList(data: Record<string, any>): string[] {
  const raw = Array.isArray(data.ids) ? data.ids : [];
  return [...new Set(raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))];
}

admin.post("/users/bulk-disable", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const ids = parseIdList(data);
  if (!ids.length) return c.json({ error: "Provide a non-empty 'ids' array." }, 400);
  // A suspension notice goes to each account by default, so a false positive can
  // be contested. Pass notify:false to disable silently (e.g. an obvious bot wave
  // whose addresses are throwaway and would only bounce).
  const notify = data.notify !== false;

  let disabled = 0;
  let notified = 0;
  const skipped: string[] = [];
  for (const id of ids) {
    const user = getUserById(id);
    if (!user) { skipped.push(id); continue; }
    // Never disable the last active admin.
    if (user.role === "admin" && countAdmins() <= 1) { skipped.push(id); continue; }
    updateUser(id, { disabled: true });
    disabled++;
    // Only a fresh disable is announced; a re-disable is not emailed twice.
    if (notify && !user.disabled && (await notifyDisabled(user))) notified++;
  }
  return c.json({ disabled, notified, skipped });
});

admin.post("/users/bulk-delete", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const ids = parseIdList(data);
  if (!ids.length) return c.json({ error: "Provide a non-empty 'ids' array." }, 400);

  let deleted = 0;
  const skipped: string[] = [];
  for (const id of ids) {
    // deleteUserEverywhere already refuses a missing id and the last admin.
    if (deleteUserEverywhere(id)) deleted++;
    else skipped.push(id);
  }
  return c.json({ deleted, skipped });
});

/**
 * Find accounts that look like spam: signed up with a disposable email domain
 * (the built-in list plus the operator's `blockedEmailDomains`), or an
 * unverified, zero-balance, zero-usage account. Used both to report (dry run)
 * and to delete.
 *
 * Query params:
 *  - `dryRun=1` — report only; changes nothing.
 *  - `olderThanHours=N` — only accounts at least N hours old (default 0).
 *  - `unverifiedOnly=1` — match only `emailVerified=0` accounts as well; the
 *    disposable-email test is always applied.
 */
admin.post("/users/purge-spam", (c) => {
  const url = new URL(c.req.url);
  const dryRun = url.searchParams.get("dryRun") === "1";
  const olderThanHours = Math.max(0, Number(url.searchParams.get("olderThanHours") || "0") || 0);
  const cutoff = new Date(Date.now() - olderThanHours * 3600 * 1000).toISOString();
  const blocked = blockedEmailDomains();

  // A spam candidate is: disposable email, OR zero-usage/zero-balance and old
  // enough that a real new user would have shown some activity.
  const candidates = getAllUsers().filter((u) => {
    if (u.createdAt > cutoff) return false;
    if (u.email && isDisposableEmail(u.email, blocked)) return true;
    if (olderThanHours > 0) {
      const wallet = getWallet(u.id);
      return wallet.balanceMicros === 0 && !u.emailVerified;
    }
    return false;
  });

  if (dryRun) {
    return c.json({
      dryRun: true,
      count: candidates.length,
      users: candidates.map((u) => ({ id: u.id, email: u.email, createdAt: u.createdAt })),
    });
  }

  let deleted = 0;
  const skipped: string[] = [];
  for (const u of candidates) {
    if (deleteUserEverywhere(u.id)) deleted++;
    else skipped.push(u.id);
  }
  return c.json({ deleted, skipped, matched: candidates.length });
});

// ────────────────────────────────────────────────────────────────────────────────
// Top-up requests (the support queue)
// ────────────────────────────────────────────────────────────────────────────────

function topupView(r: ReturnType<typeof getAllTopupRequests>[number]) {
  const user = getUserById(r.userId);
  return {
    id: r.id,
    userId: r.userId,
    userEmail: user?.email ?? null,
    userName: user?.displayName ?? null,
    amountUsd: microsToUsd(r.amountMicros),
    message: r.message,
    status: r.status,
    adminNote: r.adminNote,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt,
  };
}

admin.get("/topup-requests", (c) => {
  const onlyPending = c.req.query("pending") === "1";
  return c.json({
    pendingCount: countPendingTopups(),
    requests: getAllTopupRequests(onlyPending).map(topupView),
  });
});

/**
 * Approve or reject a pending top-up. Approval credits the wallet through the
 * same ledger as a manual top-up, then the user is emailed the outcome.
 */
admin.post("/topup-requests/:id/resolve", async (c) => {
  const id = c.req.param("id");
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const approve = data.approve === true;
  const note = typeof data.note === "string" ? data.note.trim() : "";

  const before = getTopupRequest(id);
  if (!before) return c.json({ error: "Request not found" }, 404);
  if (before.status !== "pending") return c.json({ error: "This request has already been resolved." }, 409);

  const resolved = resolveTopupRequest(id, approve, note);
  if (!resolved) return c.json({ error: "Could not resolve the request." }, 400);

  // Tell the user; best-effort, never blocks the response.
  const user = getUserById(resolved.userId);
  if (user?.email) {
    sendTopupResolved(user.email, approve, microsToUsd(resolved.amountMicros), note, user.locale).catch(() => {});
  }

  return c.json(topupView(resolved));
});

// ────────────────────────────────────────────────────────────────────────────────
// Gift codes (redeemable credit or free-model tokens)
// ────────────────────────────────────────────────────────────────────────────────

/** The shape the dashboard renders for one code, plus its redemptions on detail. */
function giftCodeView(g: ReturnType<typeof getAllGiftCodes>[number], withRedemptions = false) {
  return {
    code: g.code,
    kind: g.kind,
    creditUsd: microsToUsd(g.creditMicros),
    tokens: g.tokens,
    note: g.note,
    maxRedemptions: g.maxRedemptions,
    redeemedCount: g.redeemedCount,
    // Convenience flags the dashboard badges on, so the client does not have to
    // re-derive "is this still live" from four fields.
    enabled: g.enabled,
    expired: g.expiresAt ? Date.parse(g.expiresAt) <= Date.now() : false,
    exhausted: g.maxRedemptions > 0 && g.redeemedCount >= g.maxRedemptions,
    expiresAt: g.expiresAt,
    createdAt: g.createdAt,
    ...(withRedemptions
      ? {
          redemptions: getGiftRedemptions(g.code).map((r) => ({
            id: r.id,
            userEmail: r.userEmail,
            userId: r.userId,
            kind: r.kind,
            creditUsd: microsToUsd(r.creditMicros),
            tokens: r.tokens,
            redeemedAt: r.redeemedAt,
          })),
        }
      : {}),
  };
}

admin.get("/gift-codes", (c) => c.json(getAllGiftCodes(200).map((g) => giftCodeView(g))));

admin.get("/gift-codes/:code", (c) => {
  const code = c.req.param("code");
  const gift = getGiftCode(code);
  if (!gift) return c.json({ error: "Gift code not found" }, 404);
  return c.json(giftCodeView(gift, true));
});

/**
 * Mint a gift code. `kind` picks what it is worth: `credit` reads `creditUsd`,
 * `tokens` reads `tokens`. The other value is zero, so the row says plainly
 * what the code grants. `maxRedemptions` 0 = unlimited; `expiresAt` optional.
 */
admin.post("/gift-codes", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const kind = data.kind === "tokens" ? "tokens" : data.kind === "credit" ? "credit" : null;
  if (!kind) return c.json({ error: "Choose a gift-code type: 'credit' or 'tokens'." }, 400);

  let creditUsd: number | undefined;
  let tokens: number | undefined;
  if (kind === "credit") {
    creditUsd = Number(data.creditUsd);
    if (!Number.isFinite(creditUsd) || creditUsd <= 0) {
      return c.json({ error: "Enter a credit amount greater than zero (USD)." }, 400);
    }
    if (creditUsd > 100000) return c.json({ error: "That credit amount is too large." }, 400);
  } else {
    tokens = Number(data.tokens);
    if (!Number.isFinite(tokens) || !Number.isInteger(tokens) || tokens <= 0) {
      return c.json({ error: "Enter a whole number of tokens greater than zero." }, 400);
    }
    if (tokens > 1_000_000_000) return c.json({ error: "That token amount is too large." }, 400);
  }

  const maxRedemptions = Number(data.maxRedemptions);
  if (data.maxRedemptions !== undefined && data.maxRedemptions !== null && data.maxRedemptions !== "") {
    if (!Number.isInteger(maxRedemptions) || maxRedemptions < 0) {
      return c.json({ error: "'maxRedemptions' must be a whole number (0 = unlimited)." }, 400);
    }
  }

  let expiresAt: string | null = null;
  if (typeof data.expiresAt === "string" && data.expiresAt.trim()) {
    const when = new Date(data.expiresAt);
    if (Number.isNaN(when.getTime())) return c.json({ error: "That expiry date is not valid." }, 400);
    expiresAt = when.toISOString();
  }

  const gift = createGiftCode(
    {
      kind,
      creditUsd,
      tokens,
      note: typeof data.note === "string" ? data.note.trim() : "",
      maxRedemptions: Number.isInteger(maxRedemptions) ? maxRedemptions : 0,
      expiresAt,
    },
    "admin"
  );
  return c.json(giftCodeView(gift), 201);
});

/** Turn a code on or off. Off stops new redemptions; history is untouched. */
admin.patch("/gift-codes/:code", async (c) => {
  const code = c.req.param("code");
  const existing = getGiftCode(code);
  if (!existing) return c.json({ error: "Gift code not found" }, 404);
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  if (typeof data.enabled !== "boolean") {
    return c.json({ error: "'enabled' must be true or false." }, 400);
  }
  return c.json(giftCodeView(setGiftCodeEnabled(code, data.enabled)!));
});

// ────────────────────────────────────────────────────────────────────────────────
// Online payments (PayPal / Stripe / Waffo checkouts)
// ────────────────────────────────────────────────────────────────────────────────

/**
 * What the operator needs to set up and reconcile online payments: each
 * provider with whether it is live and where its webhook must point, every
 * checkout with what was promised, charged, credited and refunded, and the
 * recent webhook deliveries with what each one did. Read-only — nothing here
 * moves credit; the user's ledger stays the single place that does.
 */
admin.get("/payment-orders", (c) => {
  return c.json({
    providers: allPaymentProviders().map((p) => ({
      id: p.info.id,
      label: p.info.label,
      configured: p.isConfigured(),
      mode: p.mode(),
      webhookUrl: webhookUrl(p.info.id),
      setupHint: p.info.setupHint,
    })),
    orders: getAllPaymentOrders(200).map((o) => {
      const user = getUserById(o.userId);
      return {
        id: o.id,
        provider: o.provider,
        mode: o.mode,
        status: o.status,
        userEmail: user?.email ?? null,
        userName: user?.displayName ?? null,
        amountUsd: microsToUsd(o.amountMicros),
        // In the currency the provider charged, which tax or conversion may make
        // differ from the credit.
        charged: o.chargedCurrency ? { amount: o.chargedMicros / 1_000_000, currency: o.chargedCurrency } : null,
        creditedUsd: microsToUsd(o.creditedMicros),
        refundedUsd: microsToUsd(o.refundedMicros),
        extOrderId: o.extOrderId,
        error: o.error,
        createdAt: o.createdAt,
        paidAt: o.paidAt,
      };
    }),
    events: getRecentPaymentEvents(50),
  });
});

/**
 * Earn-free-tokens status and history: whether rewards are configured, the
 * callback URL to register at the network, and every task outcome across the
 * install. Read-only — the reward flow writes its own rows when the network
 * calls back.
 */
admin.get("/reward-events", (c) => {
  const base = (c.req.header("x-forwarded-host") ? `${c.req.header("x-forwarded-proto") || "https"}://${c.req.header("x-forwarded-host")}` : new URL(c.req.url).origin);
  const live = liveRewardNetworks();
  const payout = rewardPayout();
  return c.json({
    enabled: live.length > 0,
    kind: payout.kind,
    exchangeRate: payout.exchangeRate,
    currencyName: payout.currencyName,
    dailyCap: payout.dailyCap,
    // Every network and whether it is live, plus the callback URL to register at
    // each — one URL per network, since their signatures differ.
    networks: allRewardNetworks().map((n) => ({
      id: n.id,
      label: n.label,
      blurb: n.blurb,
      configured: n.isConfigured(getSettings()),
      callbackUrl: `${base}/api/rewards/callback/${n.id}`,
    })),
    events: getAllRewardEvents(200).map((e) => {
      const user = getUserById(e.userId);
      return {
        id: e.id,
        provider: e.provider,
        userEmail: user?.email ?? null,
        userName: user?.displayName ?? null,
        status: e.status,
        rewardUnits: e.rewardUnits,
        currencyUsd: e.currencyUsd,
        txId: e.txId,
        detail: e.detail,
        createdAt: e.createdAt,
        rewardedAt: e.rewardedAt,
      };
    }),
  });
});

/**
 * Who has earned from tasks, and how much — one row per account.
 *
 * Answers a question the event log cannot: "is this worth running?" beside a raw
 * feed of callbacks, an operator needs per-account totals and the completion
 * rate. A user with 40 attempts and 2 completions tells a different story from
 * one with 5 attempts and 5, and only the aggregate shows it.
 */
admin.get("/reward-earners", (c) => {
  const payout = rewardPayout();
  const rows = getRewardEarners();
  return c.json({
    kind: payout.kind,
    currencyName: payout.currencyName,
    // Totals across the install, so the header does not have to re-add the rows.
    totals: {
      users: rows.length,
      attempts: rows.reduce((n, r) => n + r.attempts, 0),
      credited: rows.reduce((n, r) => n + r.credited, 0),
      earnedUnits: rows.reduce((n, r) => n + r.earnedUnits, 0),
      earnedUsdMicros: rows.reduce((n, r) => n + r.earnedUsdMicros, 0),
    },
    earners: rows,
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// Email / SMTP
// ────────────────────────────────────────────────────────────────────────────────

/** Send a test email to confirm the SMTP settings actually work. */
admin.post("/email/test", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);
  const to = String(data.to ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return c.json({ error: "Enter a valid email address to send the test to." }, 400);
  }
  const result = await sendTest(to);
  if (!result.ok) return c.json({ error: result.error }, 400);
  return c.json({ ok: true });
});

/**
 * Send an admin-composed email to specific users or everyone.
 *
 * `recipients: "all"` fans out to every account that has an email; otherwise
 * `userIds` names the accounts. Addresses are resolved server-side from user ids
 * (the admin never types raw addresses), so a broadcast can only reach real
 * accounts. Disabled accounts are skipped.
 */
admin.post("/email/broadcast", async (c) => {
  const data = await readJson(c);
  if (isBodyError(data)) return c.json({ error: data.__error }, 400);

  const subject = String(data.subject ?? "").trim();
  const body = String(data.body ?? "").trim();
  // The composer sends `body` as HTML when the admin used the rich editor and
  // as plain text otherwise; `format` says which. Default is plain text so an
  // older dashboard (or a direct API call) keeps the old escaped rendering.
  const format = data.format === "html" ? "html" : "text";
  if (!subject) return c.json({ error: "A subject is required." }, 400);
  if (!body) return c.json({ error: "The message body is empty." }, 400);

  const all = getAllUsers().filter((u) => u.email && !u.disabled);
  let targets = all;
  if (data.recipients !== "all") {
    const ids = new Set(Array.isArray(data.userIds) ? data.userIds.filter((v: any) => typeof v === "string") : []);
    if (ids.size === 0) return c.json({ error: "Pick at least one recipient, or choose everyone." }, 400);
    targets = all.filter((u) => ids.has(u.id));
  }

  const emails = [...new Set(targets.map((u) => u.email!).filter(Boolean))];
  if (emails.length === 0) return c.json({ error: "None of the selected users has an email address." }, 400);
  // Fail before starting a job that would produce nothing. A misconfigured
  // relay is an immediate, fixable error and belongs in the form, not in a
  // background job the admin has to poll to find out about.
  if (!isEmailConfigured()) {
    return c.json({ error: "Nothing was sent. Check that SMTP is configured and the sender is verified." }, 400);
  }

  // Answer at once with a batch id: the send is queued and drained in the
  // background, so the request neither holds the connection open for minutes
  // (a proxy would otherwise time it out with its own HTML error page) nor
  // fails once the relay's daily allowance runs out. A broadcast larger than
  // what is left today continues automatically tomorrow.
  const { batchId, total } = queueBroadcast(emails, subject, body, {
    html: format === "html",
    createdBy: null,
  });
  return c.json({ batchId, total, allowanceLeft: remainingAllowanceLabel() }, 202);
});

/**
 * Progress of one broadcast batch, for the dashboard to poll.
 *
 * Reports both what this batch has done and how much of today's relay allowance
 * remains, so the composer can say "120 sent, 220 waiting for tomorrow" rather
 * than leaving the admin to wonder why it stopped.
 */
admin.get("/email/broadcasts/:batchId", (c) => {
  const summary = getBroadcastSummary(c.req.param("batchId"));
  if (!summary) return c.json({ error: "No such broadcast." }, 404);
  return c.json({
    ...summary,
    draining: isBroadcastDraining(),
    allowanceLeft: remainingAllowanceLabel(),
  });
});

/** Every broadcast batch and its counts, newest first. */
admin.get("/email/broadcasts", (c) => {
  return c.json({
    batches: listBroadcastBatches(50),
    draining: isBroadcastDraining(),
    allowanceLeft: remainingAllowanceLabel(),
    dailyLimit: getSettings().emailDailyLimit,
  });
});

/**
 * Retry rows that were marked failed for a reason that has since been fixed,
 * and kick the drainer. Mainly useful after raising the daily limit or fixing
 * an SMTP credential — the queue does not otherwise re-attempt a failed row.
 */
admin.post("/email/broadcasts/drain", async (c) => {
  const result = await drainBroadcastQueue();
  return c.json(result);
});

// ────────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Map a caller-supplied proxy strategy onto the three values the schema allows.
 *
 * The dashboard and older clients used friendlier names ("failover", "rotate")
 * that the CHECK constraint rejects outright, so accept them as aliases instead
 * of failing the whole write. Anything unrecognised falls back to first-active.
 */
function normaliseProxyStrategy(value: any): Connection["proxyStrategy"] {
  switch (String(value ?? "").trim().toLowerCase()) {
    case "round-robin":
    case "rotate":
    case "roundrobin":
      return "round-robin";
    case "random":
      return "random";
    // "failover" means "always try the first one that is up", which is exactly
    // what pickProxyId does when no rotation strategy is set.
    case "failover":
    case "none":
    case "":
      return "none";
    default:
      return "none";
  }
}

function clampNumber(value: any, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * A pacing override from the request body.
 *
 * `null` (or anything that is not an object) clears the override, so the
 * connection falls back to its category default. An object is clamped into sane
 * non-negative integers by `normalizePacing`. Values are capped generously —
 * enough headroom for a paid seat, not enough to be a footgun.
 */
function parsePacing(value: any): Connection["pacing"] {
  if (value === null || typeof value !== "object") return null;
  return normalizePacing({
    maxConcurrent: clampNumber(value.maxConcurrent, 0, 0, 100),
    minGapMs: clampNumber(value.minGapMs, 0, 0, 60_000),
    jitterMs: clampNumber(value.jitterMs, 0, 0, 60_000),
  });
}

function sanitiseModels(input: any): ModelInfo[] | null {
  if (!Array.isArray(input)) return null;

  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const item of input) {
    const id = typeof item === "string" ? item.trim() : String(item?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const model: ModelInfo = { id, name: (typeof item === "object" && item?.name) || id };

    // Carried through rather than rebuilt, so saving the list from the model
    // manager does not switch every disabled model back on and throw away the
    // test verdicts shown next to them.
    if (typeof item === "object" && item) {
      if (typeof item.enabled === "boolean") model.enabled = item.enabled;
      const test = sanitiseModelTest(item.lastTest);
      if (test) model.lastTest = test;
    }

    models.push(model);
  }

  return models;
}

/**
 * Header names the router owns, so an override cannot quietly take them over.
 *
 * These are spread last over the executor's own headers (`BaseExecutor.execute`),
 * which is what makes a per-endpoint override usable at all — but it also means
 * an entry here would replace something the request depends on: the credential's
 * auth header, the JSON content type, or the framing of the call itself. Refused
 * on save with the reason rather than silently dropped at send time.
 */
const RESERVED_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
  "content-type",
  "content-length",
  "transfer-encoding",
  "connection",
  "host",
]);

/** RFC 7230 token: what a header name may contain. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Validate an endpoint's request-header map from a request body.
 *
 * Returns the normalised map (names and values kept as given — HTTP header
 * names are case-insensitive and `fetch` sends them verbatim), or `{ error }`
 * describing the one thing to fix. `{}` is a valid answer and means "no
 * overrides", so clearing the field is just saving an empty map.
 */
function parseRequestHeaders(input: any): Record<string, string> | { error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "Request headers must be an object of header names to values." };
  }

  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > 20) {
    return { error: `At most 20 request headers are allowed (this has ${entries.length}).` };
  }

  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  let total = 0;

  for (const [rawName, rawValue] of entries) {
    const name = String(rawName).trim();
    if (!name) return { error: "A request header name cannot be empty." };
    if (name.length > 64) return { error: `The header name "${name.slice(0, 24)}…" is longer than 64 characters.` };
    if (!HEADER_NAME.test(name)) {
      return { error: `"${name}" is not a valid header name — use letters, digits and dashes.` };
    }

    const lower = name.toLowerCase();
    if (RESERVED_REQUEST_HEADERS.has(lower)) {
      return {
        error:
          `"${name}" is set by lbrouter itself (the API key, the JSON content type, or the request framing) ` +
          `and cannot be overridden. Remove it — only the headers this endpoint's server additionally requires belong here.`,
      };
    }
    /**
     * Two spellings of one name cannot both be sent. `fetch` would keep one and
     * silently drop the other, so which value reached the server would depend on
     * map order — refused instead of guessed.
     */
    if (seen.has(lower)) {
      return { error: `"${name}" appears twice (header names are case-insensitive). Keep one.` };
    }
    seen.add(lower);

    if (typeof rawValue !== "string") {
      return { error: `The value of "${name}" must be a string.` };
    }
    if (/[\r\n]/.test(rawValue)) {
      return { error: `The value of "${name}" must be a single line — a header value cannot contain a line break.` };
    }
    if (rawValue.length > 2048) {
      return { error: `The value of "${name}" is longer than 2048 characters.` };
    }

    total += name.length + rawValue.length;
    if (total > 8192) return { error: "The request headers total more than 8 KB. Keep them to what the server needs." };

    headers[name] = rawValue;
  }

  return headers;
}

/** The headers already stored for an endpoint, for a key inheriting them. */
function existingEndpointHeaders(baseUrl: string): Record<string, string> {
  if (!baseUrl) return {};
  for (const conn of getAllConnections()) {
    if (conn.baseUrl === baseUrl && conn.headers && Object.keys(conn.headers).length > 0) {
      return conn.headers;
    }
  }
  return {};
}

/** Only the fields brouter writes itself, so a client cannot store arbitrary JSON. */
function sanitiseModelTest(input: any): ModelTestResult | undefined {
  if (!input || typeof input !== "object" || typeof input.ok !== "boolean") return undefined;

  const at = typeof input.at === "string" && input.at ? input.at : new Date().toISOString();
  const test: ModelTestResult = { ok: input.ok, at };

  if (Number.isFinite(input.latencyMs)) test.latencyMs = Number(input.latencyMs);
  if (Number.isFinite(input.status)) test.status = Number(input.status);
  if (typeof input.error === "string" && input.error) test.error = input.error.slice(0, 400);

  return test;
}

export default admin;
