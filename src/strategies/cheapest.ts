import type { ProviderFormat, ResolvedTarget } from "../types.js";
import { executeFallback, type FallbackOptions, type FallbackResult } from "./fallback.js";

/**
 * Cheapest strategy: answer with the least expensive healthy model, and climb
 * the price ladder only when it fails.
 *
 * This is the cost-aware counterpart to `fallback`. A fallback combo tries its
 * members in the order they were written, which is a *choice* the operator made
 * once and rarely revisits; the moment a cheap model is added below an expensive
 * one, every request keeps paying the expensive model's price until someone
 * notices and reorders. Sorting by cost each request means the cheapest model
 * that can answer does answer, and a price change on a member needs no edit to
 * the combo at all.
 *
 * A member with no cost is not dropped — it is placed after every priced member,
 * so an unpriced model still serves as a fallback but never wins on price it does
 * not advertise. Ties keep their authored order, so equal-cost members behave
 * exactly like a fallback combo.
 *
 * The sort is stable and total (cost, then original index), so a combo whose
 * members all share one price routes in the order the operator wrote them.
 */
export async function executeCheapest(
  comboName: string,
  targets: ResolvedTarget[],
  body: any,
  inboundFormat: ProviderFormat = "openai",
  options: FallbackOptions = {}
): Promise<FallbackResult> {
  if (targets.length === 0) {
    throw new Error("No targets available");
  }

  return executeFallback(cheapestOrder(targets), body, inboundFormat, {
    ...options,
    combo: comboName,
  });
}

/**
 * Order targets cheapest-first, unpriced last, ties keeping their given order.
 *
 * Returns a new array; `targets` is left untouched. A stable sort is what keeps
 * equal-cost members in the operator's order — JavaScript's `Array.sort` is
 * stable in every engine Node ships, and the index tiebreak makes that explicit
 * rather than relying on it.
 */
export function cheapestOrder(targets: ResolvedTarget[]): ResolvedTarget[] {
  return targets
    .map((target, index) => ({ target, index, cost: target.cost }))
    .sort((a, b) => {
      const ca = typeof a.cost === "number" && a.cost >= 0 ? a.cost : Infinity;
      const cb = typeof b.cost === "number" && b.cost >= 0 ? b.cost : Infinity;
      if (ca !== cb) return ca - cb;
      return a.index - b.index;
    })
    .map((entry) => entry.target);
}
