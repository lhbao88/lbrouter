import type { Connection } from "../types.js";
import { getConnectionsByProvider } from "../store/repos.js";
import { isInCooldown } from "./errors.js";
import { getSettings } from "../settings.js";

export type BalanceMode = "round-robin" | "weighted" | "least-latency" | "priority";

/**
 * Get healthy connections for a provider (enabled, not in cooldown, usable credentials).
 */
export function getHealthyConnections(provider: string): Connection[] {
  const connections = getConnectionsByProvider(provider);

  return connections.filter((conn) => {
    if (!conn.enabled) return false;
    if (isInCooldown(conn.cooldownUntil)) return false;
    // A connection whose credentials failed to decrypt cannot authenticate.
    if (!conn.credentials || Object.keys(conn.credentials).length === 0) return false;
    return true;
  });
}

const poolState = new Map<string, number>();

/**
 * Order a specific list of connections by the chosen balance mode.
 *
 * Split out from {@link orderConnections} because two callers need it over
 * different sets: the registry path orders every healthy connection of a
 * provider, while the compatible-endpoint path has already narrowed to the keys
 * of one gateway and must not have the sibling gateways pulled back in. Both
 * want the same tiering and rotation, so the logic lives here once.
 *
 * `stateKey` is only read by round-robin, to keep a rotation cursor per pool.
 */
export function orderPool(
  healthy: Connection[],
  mode: BalanceMode,
  stateKey: string
): Connection[] {
  if (healthy.length <= 1) return healthy;

  // Lower priority number wins; connections outside the best tier are kept as backups.
  const byPriority = [...healthy].sort((a, b) => a.priority - b.priority);
  const bestPriority = byPriority[0].priority;
  const primary = byPriority.filter((c) => c.priority === bestPriority);
  const backups = byPriority.filter((c) => c.priority !== bestPriority);

  let ordered: Connection[];

  switch (mode) {
    case "priority":
      /**
       * Strict order: the whole pool by priority, ties broken by weight so a
       * heavier key in the same tier still leads. Unlike the other modes this
       * keeps every tier in one flat list rather than treating lower tiers as
       * mere backups — the point of picking "priority" is that the operator
       * wants a fixed running order, not a balanced one.
       */
      ordered = [...healthy].sort(
        (a, b) => a.priority - b.priority || (b.weight || 1) - (a.weight || 1)
      );
      return ordered;

    case "least-latency":
      /**
       * Unmeasured connections go first, not last.
       *
       * `avgLatencyMs` is 0 until a request completes, and sorting that as
       * "unknown = worst" means a newly added connection is permanently last in
       * a least-latency pool: it is never picked, so it never earns a
       * measurement, so it is never picked. One probe fixes it for good.
       */
      ordered = [...primary].sort((a, b) => {
        const aLatency = a.stats.avgLatencyMs || 0;
        const bLatency = b.stats.avgLatencyMs || 0;
        if (aLatency === 0 && bLatency === 0) return 0;
        if (aLatency === 0) return -1;
        if (bLatency === 0) return 1;
        return aLatency - bLatency;
      });
      break;

    case "weighted":
      ordered = weightedShuffle(primary);
      break;

    case "round-robin":
    default: {
      const state = poolState.get(stateKey) || 0;
      poolState.set(stateKey, state + 1);
      const offset = state % primary.length;
      ordered = [...primary.slice(offset), ...primary.slice(0, offset)];
      break;
    }
  }

  return [...ordered, ...backups];
}

/**
 * Order every healthy connection of a provider by the chosen balance mode.
 * Callers get the whole list so they can fall through to the next connection
 * when one fails, rather than failing the request outright.
 */
export function orderConnections(
  provider: string,
  mode: BalanceMode = "weighted"
): Connection[] {
  return orderPool(getHealthyConnections(provider), mode, provider);
}

/**
 * Shuffle so that a connection's chance of landing first is proportional to its
 * weight, then to the second slot among the rest, and so on. Connections with
 * recent consecutive failures are damped so a flaky key stops soaking up traffic
 * before its cooldown even triggers.
 */
function weightedShuffle(connections: Connection[]): Connection[] {
  // Read once, not once per candidate: the value is identical for the whole shuffle.
  const maxPenalty = getSettings().maxFailurePenalty;
  const pool = connections.map((conn) => ({
    conn,
    weight: Math.max(0.01, effectiveWeight(conn, maxPenalty)),
  }));
  const result: Connection[] = [];

  while (pool.length > 0) {
    const total = pool.reduce((sum, item) => sum + item.weight, 0);
    let roll = Math.random() * total;
    let index = pool.length - 1;

    for (let i = 0; i < pool.length; i++) {
      roll -= pool[i].weight;
      if (roll <= 0) {
        index = i;
        break;
      }
    }

    result.push(pool[index].conn);
    pool.splice(index, 1);
  }

  return result;
}

function effectiveWeight(conn: Connection, maxPenalty: number): number {
  const base = conn.weight > 0 ? conn.weight : 1;
  // Halve the weight once per consecutive failure, up to `maxFailurePenalty`
  // halvings (default 3 → a floor of 1/8 of the original).
  const penalty = Math.min(maxPenalty, conn.stats.consecutiveFailures);
  return base / Math.pow(2, penalty);
}

/**
 * Pick one connection from the pool.
 */
export function pickConnection(
  provider: string,
  mode: BalanceMode = "weighted"
): Connection | null {
  const ordered = orderConnections(provider, mode);
  return ordered[0] ?? null;
}

/**
 * Reset pool state (called when connections change)
 */
export function resetPool(provider?: string): void {
  if (provider) {
    poolState.delete(provider);
  } else {
    poolState.clear();
  }
}
