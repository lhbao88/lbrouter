import type { Proxy, ProxyConfig } from "../types.js";
import { proxyFetch } from "./proxyFetch.js";

/**
 * Test proxy and return egress IP + latency
 */
export async function testProxy(proxy: Proxy): Promise<{
  success: boolean;
  egressIp: string | null;
  latencyMs: number;
  error: string | null;
}> {
  const startTime = Date.now();

  const proxyConfig: ProxyConfig = {
    enabled: true,
    url: proxy.url,
    type: proxy.type,
    noProxy: proxy.noProxy,
    strictProxy: true, // Always strict during test
  };

  try {
    // Use ipify to get egress IP
    const response = await proxyFetch(
      "https://api.ipify.org?format=json",
      {
        method: "GET",
        signal: AbortSignal.timeout(10000), // 10s timeout
      },
      proxyConfig
    );

    const latencyMs = Date.now() - startTime;

    if (!response.ok) {
      return {
        success: false,
        egressIp: null,
        latencyMs,
        error: `HTTP ${response.status}: ${response.statusText}`,
      };
    }

    const data = (await response.json()) as { ip?: string };
    const egressIp = data.ip || null;

    return {
      success: true,
      egressIp,
      latencyMs,
      error: null,
    };
  } catch (error: any) {
    const latencyMs = Date.now() - startTime;
    return {
      success: false,
      egressIp: null,
      latencyMs,
      error: error.message || String(error),
    };
  }
}
