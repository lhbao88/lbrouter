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

  /**
   * An account-login connection never rotates proxies, whatever its stored
   * strategy says.
   *
   * A personal CLI's IP is part of what the provider recognises it by. Rotating
   * through several egresses — round-robin per request, or random — makes one
   * account appear to be signing in from a different address every few seconds,
   * which is a stronger abuse signal than the shared host IP the assignment was
   * meant to hide. With several proxies assigned it stays on the first active
   * one; with one, rotation was a no-op anyway. API-key connections keep the
   * strategy they were given: a paid key the operator owns has no such identity
   * to protect.
   */
  const strategy =
    connection.authType === "oauth" ? "none" : connection.proxyStrategy;

  const proxyId = pickProxyId(
    connection.proxyIds,
    strategy,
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
      // A pinned connection never takes the direct route, so this is hard-strict.
      // Otherwise keep the per-proxy choice, but treat a deleted row as strict —
      // refusing is the recoverable direction.
      strictProxy:
        connection.proxyPinned === true ||
        connection.proxyIds.some((id) => getProxyById(id)?.strictProxy ?? true),
      unavailable: true,
    };
  }

  return {
    enabled: true,
    url: proxy.url,
    type: proxy.type,
    noProxy: proxy.noProxy,
    // A pinned connection is strict on this hop too: the pin's whole point is
    // that a failed proxy must not fall back to the host's own address. The
    // per-proxy `strictProxy` flag only decides it for an unpinned connection.
    strictProxy: connection.proxyPinned === true || proxy.strictProxy,
  };
}
