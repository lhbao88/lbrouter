import { ProxyAgent } from "undici";
import { config } from "../config.js";
import { getSettings } from "../settings.js";
import { closeSocksAgent, clearSocksAgents } from "./socks.js";

/**
 * LRU cache of proxy agents, keyed by proxy URL *and* connect timeout.
 *
 * Both halves matter. The URL because one agent holds the tunnels for one proxy;
 * the timeout because it is baked into the agent at construction and cannot be
 * changed afterwards — a timeout edited in Settings would otherwise keep sending
 * traffic through agents built with the old one until they happened to be
 * evicted.
 */
const dispatchers = new Map<string, ProxyAgent>();

interface AgentOptions {
  /** How long the dial + tunnel + TLS handshake may take before it is abandoned. */
  connectTimeoutMs?: number;
}

function cacheKey(proxyUrl: string, connectTimeoutMs: number): string {
  return `${proxyUrl}|${connectTimeoutMs}`;
}

/**
 * Get or create a cached ProxyAgent for a proxy URL.
 *
 * `connectTimeoutMs` is handed to undici as the *connector* timeout, not as a
 * fetch deadline: without it undici uses 10 s, and thereafter a slow tunnel is
 * reported as `Connect Timeout Error (…, timeout: 10000ms)` with no retry and no
 * fallback — which is exactly the failure that looked like "the proxy works when
 * tested but fails in use". Both halves of the connection get it:
 *
 *  - `proxyTls.timeout` covers dialling the proxy itself,
 *  - `requestTls.timeout` covers the tunneled TLS handshake to the upstream host
 *    (`api.xingchiapi.com:443`), which is the one the error message names.
 */
export async function getDispatcher(
  proxyUrl: string,
  options: AgentOptions = {}
): Promise<ProxyAgent> {
  const connectTimeoutMs = options.connectTimeoutMs ?? getSettings().proxyConnectTimeoutMs;
  const key = cacheKey(proxyUrl, connectTimeoutMs);

  const cached = dispatchers.get(key);
  if (cached) {
    // Re-insert to move it to the back. Map iterates in insertion order, so
    // without this the eviction below drops the *oldest inserted* agent — which
    // can be the busiest proxy in the pool, while idle ones survive.
    dispatchers.delete(key);
    dispatchers.set(key, cached);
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

  const agent = new ProxyAgent({
    uri: proxyUrl,
    proxyTls: { timeout: connectTimeoutMs },
    requestTls: { timeout: connectTimeoutMs },
  });
  dispatchers.set(key, agent);

  return agent;
}

/**
 * Release every agent cached for one proxy URL.
 *
 * Called when a proxy is edited or deleted. The cache is keyed by URL *and*
 * timeout, so this drops every timeout variant of the URL rather than the one
 * the caller happened to know about. The SOCKS cache is keyed by URL alone and
 * released here too, since the caller only knows the URL, not the type.
 */
export function closeDispatcher(proxyUrl: string): void {
  closeSocksAgent(proxyUrl);
  const prefix = `${proxyUrl}|`;
  for (const [key, agent] of [...dispatchers]) {
    if (key !== proxyUrl && !key.startsWith(prefix)) continue;
    dispatchers.delete(key);
    agent.close().catch(() => {
      /* already closing, or no connections to drain */
    });
  }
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
