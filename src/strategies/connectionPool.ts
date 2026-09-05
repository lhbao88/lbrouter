import type { Connection } from "../types.js";
import { getConnectionsByProvider } from "../store/repos.js";
import { isInCooldown } from "./errors.js";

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
 * Order every healthy connection of a provider by the chosen balance mode.
 * Callers get the whole list so they can fall through to the next connection
 * when one fails, rather than failing the request outright.
 */
export function orderConnections(
  provider: string,
  mode: BalanceMode = "weighted"
): Connection[] {
  const healthy = getHealthyConnections(provider);
  if (healthy.length <= 1) return healthy;

  // Lower priority number wins; connections outside the best tier are kept as backups.
  const byPriority = [...healthy].sort((a, b) => a.priority - b.priority);
  const bestPriority = byPriority[0].priority;
  const primary = byPriority.filter((c) => c.priority === bestPriority);
  const backups = byPriority.filter((c) => c.priority !== bestPriority);

  let ordered: Connection[];

  switch (mode) {
    case "priority":
      ordered = primary;
      break;

    case "least-latency":
      ordered = [...primary].sort((a, b) => {
        const aLatency = a.stats.avgLatencyMs || Number.MAX_SAFE_INTEGER;
        const bLatency = b.stats.avgLatencyMs || Number.MAX_SAFE_INTEGER;
        return aLatency - bLatency;
      });
      break;

    case "weighted":
      ordered = weightedShuffle(primary);
      break;

    case "round-robin":
    default: {
      const state = poolState.get(provider) || 0;
      poolState.set(provider, state + 1);
      const offset = state % primary.length;
      ordered = [...primary.slice(offset), ...primary.slice(0, offset)];
      break;
    }
  }

  return [...ordered, ...backups];
}

/**
 * Shuffle so that a connection's chance of landing first is proportional to its
 * weight, then to the second slot among the rest, and so on. Connections with
 * recent consecutive failures are damped so a flaky key stops soaking up traffic
 * before its cooldown even triggers.
 */
function weightedShuffle(connections: Connection[]): Connection[] {
  const pool = connections.map((conn) => ({
    conn,
    weight: Math.max(0.01, effectiveWeight(conn)),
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

function effectiveWeight(conn: Connection): number {
  const base = conn.weight > 0 ? conn.weight : 1;
  // Halve the weight per consecutive failure, floored at 1/8 of the original.
  const penalty = Math.min(3, conn.stats.consecutiveFailures);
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
