import { ProxyAgent } from "undici";
import { config } from "../config.js";

// LRU cache for proxy agents
const dispatchers = new Map<string, ProxyAgent>();

/**
 * Get or create cached ProxyAgent for proxy URL
 */
export async function getDispatcher(proxyUrl: string): Promise<ProxyAgent> {
  if (dispatchers.has(proxyUrl)) {
    return dispatchers.get(proxyUrl)!;
  }

  // Evict oldest entry if max size reached
  if (dispatchers.size >= config.PROXY_DISPATCHER_MAX) {
    const firstKey = dispatchers.keys().next().value;
    if (firstKey !== undefined) {
      dispatchers.get(firstKey)?.close();
      dispatchers.delete(firstKey);
    }
  }

  // Create new ProxyAgent
  const agent = new ProxyAgent({ uri: proxyUrl });
  dispatchers.set(proxyUrl, agent);

  return agent;
}

/**
 * Clear all cached dispatchers
 */
export function clearDispatchers(): void {
  for (const agent of dispatchers.values()) {
    agent.close();
  }
  dispatchers.clear();
}
