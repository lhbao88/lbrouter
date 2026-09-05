import { ProxyAgent } from "undici";
import type { ProxyConfig } from "../types.js";
import { getDispatcher } from "./dispatchers.js";
import { getSocksAgent } from "./socks.js";

/**
 * Check if target URL should bypass proxy based on NO_PROXY pattern
 */
function shouldBypass(targetUrl: string, noProxy: string): boolean {
  if (!noProxy) return false;

  let hostname: string;
  try {
    hostname = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return false;
  }

  const patterns = noProxy
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);

  return patterns.some((pattern) => {
    // "*" matches everything
    if (pattern === "*") return true;

    // ".suffix" matches hostname ending with suffix or exact match without leading dot
    if (pattern.startsWith(".")) {
      return hostname.endsWith(pattern) || hostname === pattern.slice(1);
    }

    // "example.com" matches exact or subdomain
    return hostname === pattern || hostname.endsWith(`.${pattern}`);
  });
}

/**
 * Get env proxy URL for target
 */
function getEnvProxyUrl(targetUrl: string): string | null {
  // Check NO_PROXY first
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || "";
  if (shouldBypass(targetUrl, noProxy)) {
    return null;
  }

  let protocol: string;
  try {
    protocol = new URL(targetUrl).protocol;
  } catch {
    return null;
  }

  if (protocol === "https:") {
    return (
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      null
    );
  }

  return (
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    null
  );
}

/**
 * Normalize proxy URL (allow host:port shorthand)
 */
function normalizeProxyUrl(proxyUrl: string): string {
  if (!proxyUrl) return "";

  try {
    new URL(proxyUrl);
    return proxyUrl;
  } catch {
    // Allow "127.0.0.1:7890" style
    return `http://${proxyUrl}`;
  }
}

/**
 * Fetch with proxy support
 *
 * @param url - Target URL
 * @param init - Fetch options
 * @param proxyConfig - Proxy configuration (null = use env proxy)
 */
export async function proxyFetch(
  url: string | URL,
  init: RequestInit = {},
  proxyConfig: ProxyConfig | null = null
): Promise<Response> {
  const targetUrl = typeof url === "string" ? url : url.toString();

  // Determine proxy to use
  let proxyUrl: string | null = null;
  let strictProxy = false;
  let noProxy = "";

  if (proxyConfig?.enabled) {
    // Use explicit proxy config
    proxyUrl = proxyConfig.url;
    strictProxy = proxyConfig.strictProxy;
    noProxy = proxyConfig.noProxy;
  } else {
    // Fall back to env proxy
    const envProxy = getEnvProxyUrl(targetUrl);
    if (envProxy) {
      proxyUrl = normalizeProxyUrl(envProxy);
    }
  }

  // Check noProxy bypass
  if (proxyUrl && noProxy && shouldBypass(targetUrl, noProxy)) {
    proxyUrl = null;
  }

  // No proxy — direct fetch
  if (!proxyUrl) {
    return fetch(url, init);
  }

  // Fetch via proxy
  try {
    let dispatcher;

    if (proxyConfig?.type === "socks5") {
      // SOCKS5 requires custom agent
      dispatcher = await getSocksAgent(proxyUrl, targetUrl);
    } else {
      // HTTP/HTTPS proxy via undici ProxyAgent
      dispatcher = await getDispatcher(proxyUrl);
    }

    return await fetch(url, {
      ...init,
      // @ts-ignore - undici dispatcher extension
      dispatcher,
    });
  } catch (error: any) {
    // Proxy failed
    if (strictProxy) {
      // Fail hard when strictProxy=true
      throw new Error(
        `Proxy failed (strictProxy=true): ${error.message || error}`
      );
    }

    // Warn and fall back to direct
    console.warn(`[proxyFetch] Proxy failed, falling back to direct: ${error.message}`);
    return fetch(url, init);
  }
}
