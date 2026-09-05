import type { Connection, ResolvedTarget } from "../types.js";
import { getComboByName } from "../store/repos.js";
import { getRegistryByAlias } from "../providers/index.js";
import { orderConnections, type BalanceMode } from "./connectionPool.js";
import { resolveProxyConfig } from "../net/resolveProxy.js";
import { getProxyById } from "../store/repos.js";

/**
 * Parse model string: "provider/model" or "combo:name"
 */
export function parseModelString(modelStr: string): {
  type: "direct" | "combo";
  provider?: string;
  model?: string;
  comboName?: string;
} {
  // Combo format: "combo:name" or "@name"
  if (modelStr.startsWith("combo:") || modelStr.startsWith("@")) {
    const comboName = modelStr.startsWith("@") ? modelStr.slice(1) : modelStr.slice(6);
    return { type: "combo", comboName };
  }

  // Direct format: "alias/model-id" — the model id itself may contain slashes
  // (e.g. openrouter's "or/meta-llama/llama-3.1-70b-instruct").
  const slash = modelStr.indexOf("/");
  if (slash <= 0 || slash === modelStr.length - 1) {
    throw new Error(`Invalid model format: ${modelStr}. Use "provider/model" or "@combo"`);
  }

  return {
    type: "direct",
    provider: modelStr.slice(0, slash),
    model: modelStr.slice(slash + 1),
  };
}

function buildTarget(
  providerId: string,
  modelId: string,
  connection: Connection
): ResolvedTarget {
  const proxyConfig = resolveProxyConfig(connection);
  const proxy = proxyConfig?.url
    ? getProxyById(
        connection.proxyIds.find((id) => getProxyById(id)?.url === proxyConfig.url) || ""
      )
    : null;

  return {
    provider: providerId,
    model: modelId,
    connection,
    proxy,
    weight: connection.weight,
  };
}

/**
 * Resolve provider/model into one target per healthy connection, ordered by the
 * balance mode. Returning every connection is what lets a 429 on one API key
 * fall through to the next key of the same provider.
 */
export function resolveDirectAll(
  providerAlias: string,
  modelId: string,
  mode: BalanceMode = "weighted"
): ResolvedTarget[] {
  const entry = getRegistryByAlias(providerAlias);
  if (!entry) {
    throw new Error(`Unknown provider alias: ${providerAlias}`);
  }

  const ordered = orderConnections(entry.id, mode);
  return selectByModel(ordered, modelId).map((conn) =>
    buildTarget(entry.id, modelId, conn)
  );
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
 */
function selectByModel(connections: Connection[], modelId: string): Connection[] {
  const serves: Connection[] = [];
  const unscanned: Connection[] = [];
  const lacks: Connection[] = [];

  for (const conn of connections) {
    if (conn.models.length === 0) unscanned.push(conn);
    else if (conn.models.some((m) => m.id === modelId)) serves.push(conn);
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
    throw new Error(`Combo not found: ${comboName}`);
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
    if (parsed.type !== "direct") {
      console.warn(`[resolveCombo] Nested combos are not supported: ${modelStr}`);
      return;
    }

    let entryTargets: ResolvedTarget[];
    try {
      // Fusion sends one request per member, so each member must appear exactly
      // once; the other strategies benefit from having every key as a fallback.
      entryTargets =
        combo.strategy === "fusion"
          ? resolveDirectAll(parsed.provider!, parsed.model!).slice(0, 1)
          : resolveDirectAll(parsed.provider!, parsed.model!);
    } catch (error: any) {
      console.warn(`[resolveCombo] ${error.message}`);
      return;
    }

    // Combo-level weights override the per-connection weight so users can bias
    // traffic between members without editing each connection.
    const comboWeight = combo.weights?.[index];
    for (const target of entryTargets) {
      targets.push(
        comboWeight !== undefined ? { ...target, weight: comboWeight } : target
      );
    }
  });

  // Resolve judge for fusion
  let judgeTarget: ResolvedTarget | undefined;
  if (combo.strategy === "fusion" && combo.judgeModel) {
    try {
      const parsed = parseModelString(combo.judgeModel);
      if (parsed.type === "direct") {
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
