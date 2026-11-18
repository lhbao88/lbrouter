import type { Connection, Proxy, ResolvedTarget } from "../types.js";
import { getComboByName, getAllConnections, getConnectionsByProvider } from "../store/repos.js";
import { REGISTRY, resolveProviderKey, PROVIDER_MODELS } from "../providers/index.js";
import { orderConnections, orderPool, type BalanceMode } from "./connectionPool.js";
import { getSettings } from "../settings.js";
import { resolveProxyConfig } from "../net/resolveProxy.js";
import { getProxyById } from "../store/repos.js";
import { servesModel } from "../services/models.js";
import { prefixFor } from "../providers/prefix.js";
import { resolveContextWindow } from "./contextWindow.js";
import { isInCooldown } from "./errors.js";

/**
 * A model string the caller got wrong, as distinct from something broken here.
 *
 * The gateway's catch-all reports 500 with the thrown message, so every mistyped
 * model name — and, before the fixes below, every *correctly* typed bare name —
 * was announced to the client as an internal server error. A 500 also tells an
 * SDK to retry, which is precisely wrong for a request that can never succeed.
 */
export class ModelResolutionError extends Error {
  readonly status: 400 | 404;

  constructor(message: string, status: 400 | 404 = 400) {
    super(message);
    this.name = "ModelResolutionError";
    this.status = status;
  }
}

/**
 * Parse model string: "provider/model", "@combo", or a bare model id.
 */
export function parseModelString(modelStr: string): {
  type: "direct" | "combo" | "bare";
  provider?: string;
  model?: string;
  comboName?: string;
} {
  const trimmed = modelStr.trim();

  // Combo format: "combo:name" or "@name"
  if (trimmed.startsWith("combo:") || trimmed.startsWith("@")) {
    const comboName = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed.slice(6);
    if (!comboName) {
      throw new ModelResolutionError(`Missing combo name in '${modelStr}'`);
    }
    return { type: "combo", comboName };
  }

  if (!trimmed) {
    throw new ModelResolutionError("Model name must not be empty");
  }

  // Direct format: "alias/model-id" — the model id itself may contain slashes
  // (e.g. openrouter's "or/meta-llama/llama-3.1-70b-instruct").
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      type: "direct",
      provider: trimmed.slice(0, slash),
      model: trimmed.slice(slash + 1),
    };
  }

  /**
   * Anything else is a bare model id such as "gpt-4o".
   *
   * This used to throw, and the gateway turned the throw into a 500 — for the
   * single most likely thing to arrive, since every OpenAI client and SDK ships
   * with unqualified model names baked in. resolveBare figures out the provider.
   */
  return { type: "bare", model: trimmed };
}

function buildTarget(
  providerId: string,
  modelId: string,
  connection: Connection
): ResolvedTarget {
  const proxyConfig = resolveProxyConfig(connection);
  let proxy: Proxy | null = null;
  if (proxyConfig?.url) {
    // One lookup per id, not one per id per test: a connection with several
    // proxies used to run `getProxyById` twice for each while scanning.
    for (const id of connection.proxyIds) {
      const candidate = getProxyById(id);
      if (candidate?.url === proxyConfig.url) {
        proxy = candidate;
        break;
      }
    }
  }

  return {
    provider: providerId,
    model: modelId,
    connection,
    proxy,
    weight: connection.weight,
    // The window the connection's own catalogue advertised wins; otherwise the
    // curated table fills in. Null = unknown = "never reorder this member".
    contextWindow: resolveContextWindow(
      modelId,
      connection.models.find((m) => m.id === modelId)?.contextWindow
    ),
  };
}

/**
 * Connections whose assigned prefix is `prefix`.
 *
 * A per-endpoint prefix is not a registry alias, so it cannot be resolved
 * through `resolveProviderKey` — the connection has to be found by looking for
 * the prefix itself. {@link resolveDirectAll} tries the registry first and this
 * second, which keeps every existing alias working untouched.
 */
function connectionsByPrefix(prefix: string): Connection[] {
  return getAllConnections().filter((conn) => prefixFor(conn) === prefix);
}

/**
 * Prefer connections outside cooldown, but fall back to the cooled ones when
 * every candidate is cooling.
 *
 * Cooldown is a rest, not a deletion: a parked account should sit out a request
 * while a healthy key can serve it, yet a model whose *only* key is briefly
 * cooling must still be attempted — refusing it as "no healthy connection" (or
 * a 404) turns a ten-second rest into a wrong, permanent-looking answer. So the
 * cooled connections are kept and only pushed behind the healthy ones.
 */
function preferNotCooling(connections: Connection[]): Connection[] {
  const healthy = connections.filter((conn) => !isInCooldown(conn.cooldownUntil));
  if (healthy.length === 0) return connections;
  const cooling = connections.filter((conn) => isInCooldown(conn.cooldownUntil));
  return [...healthy, ...cooling];
}

/**
 * Resolve provider/model into one target per healthy connection, ordered by the
 * balance mode. Returning every connection is what lets a 429 on one API key
 * fall through to the next key of the same provider.
 *
 * `mode` defaults to the configured `balanceMode` setting, so a request that
 * does not care — every one through the gateway — honours the operator's choice
 * on the Settings tab. A caller can still force a mode (a test, say).
 */
export function resolveDirectAll(
  providerAlias: string,
  modelId: string,
  mode: BalanceMode = getSettings().balanceMode
): ResolvedTarget[] {
  /**
   * Accepts the registry id as well as the alias.
   *
   * The aliases are three-letter abbreviations ("oai", "ant", "gem") but the
   * names users know are "openai" and "anthropic", so "openai/gpt-4o" is what
   * they type. Matching on alias alone made that throw, which the gateway then
   * reported as a 500.
   */
  const entry = resolveProviderKey(providerAlias);

  /**
   * An endpoint's own prefix, when the registry does not know the word.
   *
   * This is what makes `minimax/deepseek-v4.1-flash` addressable at all: it is
   * not a registry alias, so only the connection carrying that prefix can
   * answer for it. Narrowed to the one endpoint, which is the whole point —
   * before this, every compatible endpoint answered to `custom` and the request
   * went to whichever the balancer picked.
   */
  if (!entry) {
    const matches = connectionsByPrefix(providerAlias);
    if (matches.length === 0) {
      throw new ModelResolutionError(
        `Unknown provider '${providerAlias}'. Known providers: ${REGISTRY.map((e) => e.id).join(", ")}.`,
        404
      );
    }

    /**
     * Only the connections under this prefix, and only if one of them really
     * serves the model.
     *
     * The check is direct rather than through `selectByModel`, whose "keep
     * everything when nothing matches" fallback exists so an unscanned
     * connection still gets a real upstream error. That reasoning does not hold
     * here: naming a prefix already picks the one endpoint, so a model it does
     * not list is a mistake the caller can fix — and routing it anyway would
     * send the request to a server that certainly does not have it, while
     * recording a failure against a connection that is fine.
     *
     * A connection with no catalogue at all has simply never been scanned, so
     * it stays a candidate; we cannot prove it lacks the model.
     */
    const usable = matches.filter(
      (conn) => conn.models.length === 0 || servesModel(conn.models, modelId)
    );
    if (usable.length === 0) {
      throw new ModelResolutionError(
        `Endpoint '${providerAlias}' does not serve '${modelId}'. Check its model list, or rescan this endpoint.`,
        404
      );
    }

    /**
     * Ordered among themselves, not through `orderConnections`.
     *
     * That helper takes a *provider* and returns every connection of it, which
     * for a prefix is the wrong set — it would put the sibling endpoint's keys
     * back into the list this branch exists to narrow. `orderPool` applies the
     * same balance mode to exactly the connections handed to it, so a prefixed
     * endpoint's keys are balanced by the operator's chosen mode just like a
     * registry provider's, rather than always in raw priority order.
     */
    const ordered = orderPool(usable, mode, `prefix:${providerAlias}`);
    // Cooldown demotion is the last word: a parked key sits behind the healthy
    // ones, but is still returned as a last resort (see `preferNotCooling`).
    const usableOrdered = preferNotCooling(ordered);
    /**
     * Addressed as the caller wrote it, not as the registry spells it.
     *
     * The registry id for every compatible endpoint is `custom`, so a failure
     * reported against it would not say which gateway was meant — and the
     * caller never typed it anyway. `providerAlias` here is the endpoint's own
     * prefix, which is exactly the address they used.
     */
    return usableOrdered.map((conn) => ({
      ...buildTarget(conn.provider, modelId, conn),
      address: `${providerAlias}/${modelId}`,
    }));
  }

  /**
   * A registry id the word also *is* an endpoint prefix for.
   *
   * `modelscope` is both a registry provider (`provider: "modelscope"`) and the
   * `modelPrefix` a compatible-endpoint connection can be given. When a
   * connection stores `provider: "custom"` with `modelPrefix: "modelscope"`, the
   * registry branch below asks `getConnectionsByProvider("modelscope")`, which
   * finds nothing — the connection is filed under `custom` — so the model
   * resolved to no target at all and a combo member silently vanished. Gather
   * this id's own connections plus any endpoint connection whose own prefix is
   * the same word, so whichever way it was configured is addressable.
   */
  const registryConns = getConnectionsByProvider(entry.id);
  const prefixConns = connectionsByPrefix(providerAlias).filter(
    (conn) => conn.provider !== entry.id
  );
  // A connection in cooldown is demoted, not dropped: it is skipped while a
  // healthy alternative exists, but kept as a last resort so the sole key of a
  // model still answers instead of vanishing into a 404. See `preferNotCooling`.
  const candidates = [...registryConns, ...prefixConns];

  const ordered = orderPool(candidates, mode, entry.id);
  return preferNotCooling(selectByModel(ordered, modelId)).map((conn) => {
    /**
     * A compatible endpoint carries the registry id `custom`, so a target built
     * from it would log `custom/<model>` and merge every gateway into one Usage
     * row. The prefix the caller actually used (here it happens to equal the
     * registry id) is the right address, exactly as the pure-prefix branch sets.
     */
    const target = buildTarget(conn.provider === entry.id ? entry.id : conn.provider, modelId, conn);
    return conn.provider === entry.id ? target : { ...target, address: `${providerAlias}/${modelId}` };
  });
}

/**
 * Resolve a bare model id — "gpt-4o", with no provider prefix.
 *
 * A combo of that name wins: it is something the user created here on purpose.
 * Otherwise every provider that can serve the id contributes its connections, so
 * a model available through two accounts falls back across both without the
 * caller having to know either exists.
 */
function resolveBare(modelId: string): {
  type: "direct" | "combo";
  targets: ResolvedTarget[];
  comboName?: string;
  judgeTarget?: ResolvedTarget;
} {
  const combo = getComboByName(modelId);
  if (combo) {
    const { targets, judgeTarget } = resolveCombo(modelId);
    return { type: "combo", targets, comboName: modelId, judgeTarget };
  }

  const providerIds = providersServing(modelId);
  if (providerIds.length === 0) {
    throw new ModelResolutionError(
      `Unknown model '${modelId}'. No connection or combo provides it — ` +
        `qualify it as 'provider/${modelId}' if the provider is configured, or add a connection first.`,
      404
    );
  }

  const targets: ResolvedTarget[] = [];
  for (const providerId of providerIds) {
    targets.push(...resolveDirectAll(providerId, modelId));
  }
  return { type: "direct", targets };
}

/**
 * Which configured providers can serve this exact model id.
 *
 * A connection's own catalogue is authoritative — it was scanned from the live
 * endpoint. The registry catalogue is consulted only for providers whose
 * connections have never been scanned, which is the normal state right after
 * someone pastes an API key.
 */
function providersServing(modelId: string): string[] {
  const scanned = new Set<string>();
  const unscanned = new Set<string>();

  for (const conn of getAllConnections()) {
    if (!conn.enabled) continue;
    if (servesModel(conn.models, modelId)) scanned.add(conn.provider);
    else if (conn.models.length === 0) unscanned.add(conn.provider);
  }

  if (scanned.size > 0) return [...scanned];

  return [...unscanned].filter((providerId) => {
    const entry = REGISTRY.find((e) => e.id === providerId);
    return entry ? (PROVIDER_MODELS[entry.alias] || []).some((m) => m.id === modelId) : false;
  });
}

/**
 * Narrow a provider's connections to the ones that can actually serve `modelId`.
 *
 * Every key of a hosted provider serves the same catalogue, so this is a no-op
 * there. It matters for self-hosted ones: two "openai-compatible" connections are
 * two different servers, and each has pulled different models. Sending a request
 * to a box that does not have the model wastes it *and* records a failure against
 * a connection that is perfectly healthy, which damps its balancing weight.
 *
 * A connection with an empty catalogue has simply never been scanned, so it stays
 * a candidate — we cannot prove it lacks the model. Connections that do advertise
 * a catalogue without this model are dropped, but only when some other candidate
 * exists: if nothing advertises it, keep everything so the caller still gets a
 * real upstream error instead of a bare "no healthy connection".
 *
 * A model switched off by hand is the one case that is never revived by that
 * fallback. "I do not want this connection serving this model" is a decision, not
 * missing information, and quietly routing to it anyway because nothing else
 * matched would undo the only thing the switch is for.
 */
function selectByModel(connections: Connection[], modelId: string): Connection[] {
  const serves: Connection[] = [];
  const unscanned: Connection[] = [];
  const lacks: Connection[] = [];

  for (const conn of connections) {
    if (conn.models.length === 0) unscanned.push(conn);
    else if (servesModel(conn.models, modelId)) serves.push(conn);
    else if (conn.models.some((m) => m.id === modelId)) continue; // disabled on purpose
    else lacks.push(conn);
  }

  const candidates = [...serves, ...unscanned];
  return candidates.length > 0 ? candidates : lacks;
}

/**
 * Resolve single provider/model to one target (highest ranked connection).
 */
export function resolveDirect(
  providerAlias: string,
  modelId: string,
  mode: BalanceMode = "weighted"
): ResolvedTarget | null {
  return resolveDirectAll(providerAlias, modelId, mode)[0] ?? null;
}

/**
 * Resolve combo to list of targets
 */
export function resolveCombo(comboName: string): {
  targets: ResolvedTarget[];
  judgeTarget?: ResolvedTarget;
} {
  const combo = getComboByName(comboName);
  if (!combo) {
    throw new ModelResolutionError(`Combo not found: ${comboName}`, 404);
  }

  const targets: ResolvedTarget[] = [];

  combo.models.forEach((modelStr, index) => {
    let parsed;
    try {
      parsed = parseModelString(modelStr);
    } catch {
      console.warn(`[resolveCombo] Invalid model format in combo: ${modelStr}`);
      return;
    }
    if (parsed.type === "combo") {
      console.warn(`[resolveCombo] Nested combos are not supported: ${modelStr}`);
      return;
    }

    let entryTargets: ResolvedTarget[];
    try {
      /**
       * A member may be a bare id, since that is what the model picker offers
       * for a self-hosted endpoint whose catalogue was typed by hand.
       */
      const all =
        parsed.type === "bare"
          ? resolveBare(parsed.model!).targets
          : resolveDirectAll(parsed.provider!, parsed.model!);

      // Fusion sends one request per member, so each member must appear exactly
      // once; the other strategies benefit from having every key as a fallback.
      entryTargets = combo.strategy === "fusion" ? all.slice(0, 1) : all;
    } catch (error: any) {
      console.warn(`[resolveCombo] ${error.message}`);
      return;
    }

    // Combo-level weights override the per-connection weight so users can bias
    // traffic between members without editing each connection.
    const comboWeight = combo.weights?.[index];
    // The per-member cost the "cheapest" strategy orders by; absent means the
    // member is unpriced and sorts last, still routable.
    const comboCost = combo.costs?.[index];
    for (const target of entryTargets) {
      let next = target;
      if (comboWeight !== undefined) next = { ...next, weight: comboWeight };
      if (comboCost !== undefined) next = { ...next, cost: comboCost };
      targets.push(next);
    }
  });

  // Resolve judge for fusion
  let judgeTarget: ResolvedTarget | undefined;
  if (combo.strategy === "fusion" && combo.judgeModel) {
    try {
      const parsed = parseModelString(combo.judgeModel);
      if (parsed.type === "bare") {
        judgeTarget = resolveBare(parsed.model!).targets[0];
      } else if (parsed.type === "direct") {
        judgeTarget = resolveDirect(parsed.provider!, parsed.model!) ?? undefined;
      }
    } catch (error: any) {
      console.warn(`[resolveCombo] Invalid judge model: ${error.message}`);
    }
  }

  return { targets, judgeTarget };
}

/**
 * Resolve model string to targets
 */
export function resolveTargets(modelStr: string): {
  type: "direct" | "combo";
  targets: ResolvedTarget[];
  comboName?: string;
  judgeTarget?: ResolvedTarget;
} {
  const parsed = parseModelString(modelStr);

  if (parsed.type === "bare") {
    return resolveBare(parsed.model!);
  }

  if (parsed.type === "direct") {
    return {
      type: "direct",
      targets: resolveDirectAll(parsed.provider!, parsed.model!),
    };
  }

  const { targets, judgeTarget } = resolveCombo(parsed.comboName!);
  return {
    type: "combo",
    targets,
    comboName: parsed.comboName,
    judgeTarget,
  };
}
