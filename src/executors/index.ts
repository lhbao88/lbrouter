import { BaseExecutor } from "./base.js";
import { DefaultExecutor } from "./default.js";

const executors: Record<string, BaseExecutor> = {};
const defaultCache = new Map<string, DefaultExecutor>();

/**
 * Get executor instance for a provider
 */
export function getExecutor(provider: string): BaseExecutor {
  // Check for specialized executor
  if (executors[provider]) {
    return executors[provider];
  }

  // Return cached default executor
  if (!defaultCache.has(provider)) {
    defaultCache.set(provider, new DefaultExecutor(provider));
  }

  return defaultCache.get(provider)!;
}

export { BaseExecutor } from "./base.js";
export { DefaultExecutor } from "./default.js";
