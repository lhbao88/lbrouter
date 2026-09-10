import type { ProviderFormat, ResolvedTarget } from "../types.js";
import { executeFallback, type FallbackOptions, type FallbackResult } from "./fallback.js";

// Round-robin state per combo
const rotateState = new Map<string, number>();

/**
 * Round-robin strategy: rotate through targets, with sticky sessions
 */
export async function executeRoundRobin(
  comboName: string,
  targets: ResolvedTarget[],
  body: any,
  stickyLimit: number = 1,
  inboundFormat: ProviderFormat = "openai",
  options: FallbackOptions = {}
): Promise<FallbackResult> {
  if (targets.length === 0) {
    throw new Error("No targets available");
  }

  // Single target — direct fallback
  if (targets.length === 1) {
    return executeFallback(targets, body, inboundFormat, { ...options, combo: comboName });
  }

  // Get rotation state
  const state = rotateState.get(comboName) || 0;
  const index = Math.floor(state / stickyLimit) % targets.length;

  // Increment state
  rotateState.set(comboName, state + 1);

  // Try selected target first, then fallback to others on error
  const primary = targets[index];
  const fallbackList = [
    primary,
    ...targets.slice(0, index),
    ...targets.slice(index + 1),
  ];

  return executeFallback(fallbackList, body, inboundFormat, { ...options, combo: comboName });
}

/**
 * Reset rotation state
 */
export function resetRoundRobin(comboName?: string): void {
  if (comboName) {
    rotateState.delete(comboName);
  } else {
    rotateState.clear();
  }
}
