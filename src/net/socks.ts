import { Agent } from "undici";
import { SocksClient } from "socks";
import { connect as tlsConnect } from "node:tls";

/**
 * Create undici Agent with SOCKS5 connect function
 */
export async function getSocksAgent(proxyUrl: string, targetUrl: string): Promise<Agent> {
  const proxyParsed = new URL(proxyUrl);
  const targetParsed = new URL(targetUrl);

  const socksOptions = {
    proxy: {
      host: proxyParsed.hostname,
      port: parseInt(proxyParsed.port || "1080", 10),
      type: 5 as const,
      userId: proxyParsed.username || undefined,
      password: proxyParsed.password || undefined,
    },
    command: "connect" as const,
    destination: {
      host: targetParsed.hostname,
      port: parseInt(targetParsed.port || (targetParsed.protocol === "https:" ? "443" : "80"), 10),
    },
  };

  return new Agent({
    connect: async (options, callback) => {
      try {
        // Open SOCKS connection
        const info = await SocksClient.createConnection(socksOptions);

        // Wrap with TLS if HTTPS
        if (targetParsed.protocol === "https:") {
          const tlsSocket = tlsConnect({
            socket: info.socket,
            servername: targetParsed.hostname,
          });

          tlsSocket.on("error", callback);
          tlsSocket.on("secureConnect", () => callback(null, tlsSocket));
        } else {
          callback(null, info.socket);
        }
      } catch (error: any) {
        callback(error, null);
      }
    },
  });
}
