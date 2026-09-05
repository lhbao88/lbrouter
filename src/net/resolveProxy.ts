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
  // Nothing assigned: no preference either way, so proxyFetch may still apply an
  // environment proxy. This is the only way to ask for a direct connection.
  if (!connection.proxyIds || connection.proxyIds.length === 0) {
    return null;
  }

  const proxyId = pickProxyId(
    connection.proxyIds,
    connection.proxyStrategy,
    connection.id
  );

  const proxy = proxyId ? getProxyById(proxyId) : null;

  /**
   * Assigned, but nothing usable — every proxy is switched off, or the row is
   * missing.
   *
   * Returning null here meant "no proxy preference", so the request went out
   * direct: toggling a proxy inactive quietly took a pinned connection off it
   * and revealed the host's own address, which is exactly what strictProxy
   * exists to prevent. Report the state instead and let proxyFetch decide.
   */
  if (!proxy) {
    return {
      enabled: true,
      url: "",
      type: "http",
      noProxy: "",
      // Strict unless every assigned proxy has opted out of it. A deleted row
      // counts as strict: refusing is the recoverable direction.
      strictProxy: connection.proxyIds.some((id) => getProxyById(id)?.strictProxy ?? true),
      unavailable: true,
    };
  }

  return {
    enabled: true,
    url: proxy.url,
    type: proxy.type,
    noProxy: proxy.noProxy,
    strictProxy: proxy.strictProxy,
  };
}
