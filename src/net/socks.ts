import { Agent } from "undici";
import { SocksClient } from "socks";
import { connect as tlsConnect } from "node:tls";
import { config } from "../config.js";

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
 * Get or create the cached Agent for a SOCKS5 proxy.
 *
 * The destination comes from the options undici passes at connect time, not from
 * the URL that happened to be first through this agent — one agent serves every
 * host reached through the same proxy.
 */
export function getSocksAgent(proxyUrl: string): Agent {
  const cached = agents.get(proxyUrl);
  if (cached) {
    // Re-insert so eviction drops the least recently used, not the oldest.
    agents.delete(proxyUrl);
    agents.set(proxyUrl, cached);
    return cached;
  }

  if (agents.size >= config.PROXY_DISPATCHER_MAX) {
    const oldest = agents.keys().next().value;
    if (oldest !== undefined) {
      agents.get(oldest)?.close().catch(() => {});
      agents.delete(oldest);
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

        tlsSocket.once("error", callback);
        tlsSocket.once("secureConnect", () => {
          tlsSocket.removeListener("error", callback);
          callback(null, tlsSocket);
        });
      } catch (error: any) {
        callback(error, null);
      }
    },
  });

  agents.set(proxyUrl, agent);
  return agent;
}

/** Release the agent for one SOCKS proxy URL, when it is edited or deleted. */
export function closeSocksAgent(proxyUrl: string): void {
  const agent = agents.get(proxyUrl);
  if (!agent) return;
  agents.delete(proxyUrl);
  agent.close().catch(() => {
    /* already closing, or nothing to drain */
  });
}

/** Drop every cached SOCKS agent. */
export function clearSocksAgents(): void {
  for (const agent of agents.values()) agent.close().catch(() => {});
  agents.clear();
}
