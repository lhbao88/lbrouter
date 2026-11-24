import { Agent } from "undici";
import { SocksClient } from "socks";
import { connect as tlsConnect } from "node:tls";
import { config } from "../config.js";
import { getSettings } from "../settings.js";

/**
 * SOCKS5 proxying.
 *
 * undici has no SOCKS support, so the tunnel is opened by hand and handed back
 * as the socket for an `Agent`'s connect step. The agents are cached per proxy
 * URL exactly like the HTTP ones: a fresh `Agent` per request never gets closed,
 * so a router sitting behind a SOCKS proxy accumulated one agent and its sockets
 * for every call it made.
 */
const agents = new Map<string, Agent>();

/**
 * One cache entry per proxy URL, with the budget it was built for.
 *
 * The connect budget is fixed when the agent is made (it is captured by the
 * connect function), so an edited setting only takes effect on a fresh agent —
 * the key therefore carries it, and a changed budget builds a new one instead of
 * silently reusing the old.
 */
const agentTimeouts = new Map<string, number>();

/**
 * Get or create the cached Agent for a SOCKS5 proxy.
 *
 * The destination comes from the options undici passes at connect time, not from
 * the URL that happened to be first through this agent — one agent serves every
 * host reached through the same proxy.
 */
export function getSocksAgent(
  proxyUrl: string,
  options: { connectTimeoutMs?: number } = {}
): Agent {
  /**
   * The budget covers the whole handshake — the SOCKS greeting, the CONNECT
   * reply, and the TLS upgrade over the tunnel. `socks` has its own 30 s default
   * that only covers the CONNECT step and is unrelated to the HTTP path's
   * setting, so a timeout edited for one kind of proxy would otherwise mean
   * something different on the other. One number, both kinds.
   */
  const connectTimeoutMs = options.connectTimeoutMs ?? getSettings().proxyConnectTimeoutMs;

  const cached = agents.get(proxyUrl);
  if (cached && agentTimeouts.get(proxyUrl) === connectTimeoutMs) {
    // Re-insert so eviction drops the least recently used, not the oldest.
    agents.delete(proxyUrl);
    agents.set(proxyUrl, cached);
    return cached;
  }
  // A different budget: the old agent cannot be retuned, so let it go.
  if (cached) {
    agents.delete(proxyUrl);
    agentTimeouts.delete(proxyUrl);
    cached.close().catch(() => {});
  }

  if (agents.size >= config.PROXY_DISPATCHER_MAX) {
    const oldest = agents.keys().next().value;
    if (oldest !== undefined) {
      agents.get(oldest)?.close().catch(() => {});
      agents.delete(oldest);
      agentTimeouts.delete(oldest);
    }
  }

  const proxy = new URL(proxyUrl);
  const socksProxy = {
    host: proxy.hostname,
    port: parseInt(proxy.port || "1080", 10),
    type: 5 as const,
    userId: proxy.username ? decodeURIComponent(proxy.username) : undefined,
    password: proxy.password ? decodeURIComponent(proxy.password) : undefined,
  };

  const agent = new Agent({
    connect: async (options: any, callback: any) => {
      try {
        // `servername` is set for TLS targets; `hostname` is always the target.
        const host = String(options.hostname || options.host || "").replace(/^\[|\]$/g, "");
        const secure = options.protocol === "https:" || Boolean(options.servername);
        const port = Number(options.port) || (secure ? 443 : 80);

        const info = await SocksClient.createConnection({
          proxy: socksProxy,
          command: "connect",
          destination: { host, port },
          timeout: connectTimeoutMs,
        });

        if (!secure) return callback(null, info.socket);

        /**
         * undici expects an already-encrypted socket back for an https origin,
         * so the TLS handshake runs over the tunnel here. `servername` has to be
         * the real host or certificate validation fails against the proxy.
         */
        const tlsSocket = tlsConnect({
          socket: info.socket,
          servername: options.servername || host,
          // Undici passes its own TLS options through; honour them so a custom
          // CA or a deliberately relaxed check still applies over SOCKS.
          ...(options.ca ? { ca: options.ca } : {}),
          ...(options.rejectUnauthorized === false ? { rejectUnauthorized: false } : {}),
        });

        /**
         * The TLS upgrade rides the tunnel it just opened, so it shares the one
         * connect budget rather than living on Node's own (long) default.
         *
         * `tls.connect` takes no handshake timeout — `handshakeTimeout` is a
         * *server* option — so this is the clock. It has to be able to end the
         * connect by itself: a tunnel whose far end accepts the socket and then
         * says nothing produces no `error` event at all, and the request would
         * otherwise wait out the whole response deadline instead of failing as a
         * connect timeout.
         */
        let settled = false;
        const settle = (error: Error | null, socket?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          tlsSocket.removeListener("error", onError);
          if (error) tlsSocket.destroy();
          callback(error, socket ?? null);
        };
        const onError = (error: Error) => settle(error, null);
        const timer = setTimeout(() => {
          const timeoutError: any = new Error(
            `SOCKS connect timeout after ${connectTimeoutMs}ms (TLS handshake to ${host}:${port})`
          );
          // The same code the HTTP path reports for the same failure, so the
          // retry and the operator-facing hint in proxyFetch treat both kinds
          // of proxy identically.
          timeoutError.code = "UND_ERR_CONNECT_TIMEOUT";
          settle(timeoutError, null);
        }, connectTimeoutMs);

        tlsSocket.once("error", onError);
        tlsSocket.once("secureConnect", () => settle(null, tlsSocket));
      } catch (error: any) {
        callback(error, null);
      }
    },
  });

  agents.set(proxyUrl, agent);
  agentTimeouts.set(proxyUrl, connectTimeoutMs);
  return agent;
}

/** Release the agent for one SOCKS proxy URL, when it is edited or deleted. */
export function closeSocksAgent(proxyUrl: string): void {
  const agent = agents.get(proxyUrl);
  if (!agent) return;
  agents.delete(proxyUrl);
  agentTimeouts.delete(proxyUrl);
  agent.close().catch(() => {
    /* already closing, or nothing to drain */
  });
}

/** Drop every cached SOCKS agent. */
export function clearSocksAgents(): void {
  for (const agent of agents.values()) agent.close().catch(() => {});
  agents.clear();
  agentTimeouts.clear();
}
