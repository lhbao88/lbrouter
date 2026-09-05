import { ProxyAgent } from "undici";
import { config } from "../config.js";
import { closeSocksAgent, clearSocksAgents } from "./socks.js";

// LRU cache for proxy agents
const dispatchers = new Map<string, ProxyAgent>();

/**
 * Get or create cached ProxyAgent for proxy URL
 */
export async function getDispatcher(proxyUrl: string): Promise<ProxyAgent> {
  const cached = dispatchers.get(proxyUrl);
  if (cached) {
    // Re-insert to move it to the back. Map iterates in insertion order, so
    // without this the eviction below drops the *oldest inserted* agent — which
    // can be the busiest proxy in the pool, while idle ones survive.
    dispatchers.delete(proxyUrl);
    dispatchers.set(proxyUrl, cached);
    return cached;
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
 * Release the agent for one proxy URL.
 *
 * Called when a proxy is edited or deleted: the cache is keyed by URL, so a
 * changed URL simply builds a second agent and the old one would sit on its open
 * sockets until it happened to be evicted. The SOCKS cache is keyed the same way
 * and released here too, since the caller only knows the URL, not the type.
 */
export function closeDispatcher(proxyUrl: string): void {
  closeSocksAgent(proxyUrl);
  const agent = dispatchers.get(proxyUrl);
  if (!agent) return;
  dispatchers.delete(proxyUrl);
  agent.close().catch(() => {
    /* already closing, or no connections to drain */
  });
}

/**
 * Clear all cached dispatchers
 */
export function clearDispatchers(): void {
  for (const agent of dispatchers.values()) {
    agent.close();
  }
  dispatchers.clear();
  clearSocksAgents();
}
