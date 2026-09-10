import type { ProviderFormat, ResolvedTarget } from "../types.js";
import { executeFallback, type FallbackOptions, type FallbackResult } from "./fallback.js";

/**
 * Weighted strategy: pick one target at random, biased by weight, then use the
 * remaining targets as fallbacks in the same weighted order.
 *
 * Compared to round-robin this spreads load in proportion to capacity (a paid
 * key with weight 10 takes ~10x the traffic of a free key with weight 1) and
 * needs no shared counter, so it behaves correctly under concurrency.
 */
export async function executeWeighted(
  comboName: string,
  targets: ResolvedTarget[],
  body: any,
  inboundFormat: ProviderFormat = "openai",
  options: FallbackOptions = {}
): Promise<FallbackResult> {
  if (targets.length === 0) {
    throw new Error("No targets available");
  }

  return executeFallback(weightedOrder(targets), body, inboundFormat, {
    ...options,
    combo: comboName,
  });
}

/**
 * Order targets so the chance of being first is proportional to weight.
 */
export function weightedOrder(targets: ResolvedTarget[]): ResolvedTarget[] {
  const pool = targets.map((target) => ({
    target,
    weight: Math.max(0.01, target.weight ?? target.connection.weight ?? 1),
  }));
  const ordered: ResolvedTarget[] = [];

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

    ordered.push(pool[index].target);
    pool.splice(index, 1);
  }

  return ordered;
}
