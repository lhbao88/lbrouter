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
 * A failure brouter diagnosed itself — an unusable proxy assignment, a proxy
 * that refused under strictProxy.
 *
 * These already say what happened and what to do about it. The executor wraps
 * raw transport failures in a sentence naming the hop, and must not bury one of
 * these inside its own wording: "Network error via proxy http://…: No usable
 * proxy: every proxy assigned to this connection is inactive or missing" reads
 * as an upstream problem and hides the actual instruction.
 */
export class TransportConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransportConfigError";
  }
}

/** The hop a request will take, as resolved from its URL and proxy config. */
export interface ResolvedRoute {
  /** The proxy that will carry it, or null when it goes direct. */
  proxyUrl: string | null;
  /** Whether a failure on that proxy forbids falling back to a direct request. */
  strictProxy: boolean;
  /** The connection is pinned to proxies and none of them is usable. */
  unavailable: boolean;
}

/**
 * Work out which hop a request takes, without sending anything.
 *
 * Separate from `proxyFetch` because the answer is also needed *after* the
 * fact: describing a failure means knowing whether the proxy or the upstream was
 * the hop that failed, and re-deriving that at the error site would be a second
 * copy of this logic to keep in step. Everything that decides the route — the
 * env-proxy fallback, the NO_PROXY bypass — lives here so both readers agree.
 */
export function resolveRoute(
  targetUrl: string,
  proxyConfig: ProxyConfig | null
): ResolvedRoute {
  if (proxyConfig?.unavailable) {
    return { proxyUrl: null, strictProxy: proxyConfig.strictProxy === true, unavailable: true };
  }

  let proxyUrl: string | null = null;
  let strictProxy = false;
  let noProxy = "";

  if (proxyConfig?.enabled) {
    proxyUrl = normalizeProxyUrl(proxyConfig.url);
    strictProxy = proxyConfig.strictProxy;
    noProxy = proxyConfig.noProxy;
  } else {
    // Fall back to env proxy
    const envProxy = getEnvProxyUrl(targetUrl);
    if (envProxy) {
      proxyUrl = normalizeProxyUrl(envProxy);
    }
  }

  if (proxyUrl && noProxy && shouldBypass(targetUrl, noProxy)) {
    proxyUrl = null;
  }

  return { proxyUrl, strictProxy, unavailable: false };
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

  /**
   * The connection is pinned to a proxy and none is usable. Going direct would
   * send the request from this host's own address — the one outcome the
   * assignment ruled out — so a strict connection fails here with something the
   * user can act on, rather than succeeding from the wrong IP or failing later
   * for a reason that looks unrelated.
   */
  if (proxyConfig?.unavailable && proxyConfig.strictProxy) {
    throw new TransportConfigError(
      "No usable proxy: every proxy assigned to this connection is inactive or missing. " +
        "Enable one, or remove the proxy assignment to allow direct requests."
    );
  }

  const { proxyUrl, strictProxy } = resolveRoute(targetUrl, proxyConfig);

  // Nothing usable to route through — direct fetch. A pinned connection never
  // reaches this: strictness was handled above, and a lax one asked for it.
  if (!proxyUrl) {
    if (proxyConfig?.unavailable) {
      console.warn("[proxyFetch] No usable proxy for this connection; going direct");
    }
    return fetch(url, init);
  }

  // Fetch via proxy
  try {
    let dispatcher;

    if (proxyConfig?.type === "socks5") {
      // SOCKS5 requires custom agent
      dispatcher = getSocksAgent(proxyUrl);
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
      // Fail hard when strictProxy=true. The proxy is named because a
      // connection can be pinned to several, and the cause is kept and unpacked
      // because undici's own message is always the same four words — "fetch
      // failed" — whatever went wrong, while the real reason (`ECONNREFUSED`, a
      // connect timeout) is only in the cause.
      throw new TransportConfigError(
        `Proxy ${proxyUrl} failed (strictProxy=true): ${describeFetchError(error)}`,
        { cause: error }
      );
    }

    // Warn and fall back to direct
    console.warn(`[proxyFetch] Proxy failed, falling back to direct: ${describeFetchError(error)}`);
    return fetch(url, init);
  }
}

/**
 * The most specific explanation a fetch error carries.
 *
 * `fetch failed` is what every undici transport failure reports at the top
 * level: a refused connection, a DNS miss and a connect timeout are one
 * indistinguishable string. The reason is in `cause`, and for an aggregate (a
 * host with several addresses, all of which failed) one level deeper still — so
 * the usable text is searched for rather than read off a fixed path.
 *
 * Exported because the fallback strategy logs the same errors into the usage
 * table, and "Proxy failed (strictProxy=true): fetch failed" was the whole of
 * what an operator had to act on.
 */
export function describeFetchError(error: any): string {
  if (!error) return "unknown error";

  const seen = new Set<any>();
  const queue: any[] = [error];
  // The top-level message is the fallback when nothing deeper says more.
  let best: string = typeof error?.message === "string" ? error.message : String(error);

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    // `code` is the precise half of undici's diagnosis: ECONNREFUSED (nothing
    // listening), UND_ERR_CONNECT_TIMEOUT (accepted nothing and said nothing),
    // ENOTFOUND (no such host).
    const code = typeof current.code === "string" ? current.code : "";
    const message = typeof current.message === "string" ? current.message : "";

    if (code && message && !message.includes(code)) best = `${message} (${code})`;
    else if (code) best = code;
    else if (message && message !== best) best = message;

    // An AggregateError of per-address attempts: any of them naming a code is
    // more useful than the aggregate's own empty message.
    if (Array.isArray(current.errors)) queue.push(...current.errors);
    if (current.cause) queue.push(current.cause);
  }

  return best;
}
