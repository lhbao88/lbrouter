import type { Connection, Proxy, ProxyConfig } from "../types.js";
import { getProxyById } from "../store/repos.js";

// Round-robin state (in-memory, per connection)
const rotateState = new Map<string, { index: number }>();

/**
 * Pick one proxy ID from a list based on strategy
 */
export function pickProxyId(
  proxyIds: string[],
  strategy: "none" | "round-robin" | "random",
  connectionId: string
): string | null {
  // Filter to active proxies only
  const activeIds = proxyIds.filter((id) => {
    const proxy = getProxyById(id);
    return proxy?.isActive;
  });

  if (activeIds.length === 0) return null;
  if (activeIds.length === 1) return activeIds[0];

  if (strategy === "round-robin") {
    const state = rotateState.get(connectionId) || { index: -1 };
    state.index = (state.index + 1) % activeIds.length;
    rotateState.set(connectionId, state);
    return activeIds[state.index];
  }

  if (strategy === "random") {
    return activeIds[Math.floor(Math.random() * activeIds.length)];
  }

  return activeIds[0];
}

/**
 * Reset rotation state (called when connection proxy config changes)
 */
export function resetRotation(connectionId?: string): void {
  if (connectionId) {
    rotateState.delete(connectionId);
  } else {
    rotateState.clear();
  }
}

/**
 * Resolve proxy config for a connection
 */
export function resolveProxyConfig(connection: Connection): ProxyConfig | null {
  // No proxy assignment
  if (!connection.proxyIds || connection.proxyIds.length === 0) {
    return null; // Will use env proxy in proxyFetch
  }

  // Pick proxy based on strategy
  const proxyId = pickProxyId(
    connection.proxyIds,
    connection.proxyStrategy,
    connection.id
  );

  if (!proxyId) {
    // All proxies inactive
    return null;
  }

  const proxy = getProxyById(proxyId);
  if (!proxy) {
    console.warn(`[resolveProxyConfig] Proxy ${proxyId} not found`);
    return null;
  }

  return {
    enabled: true,
    url: proxy.url,
    type: proxy.type,
    noProxy: proxy.noProxy,
    strictProxy: proxy.strictProxy,
  };
}
