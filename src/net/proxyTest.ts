import type { Proxy, ProxyConfig } from "../types.js";
import { proxyFetch } from "./proxyFetch.js";

/**
 * Endpoints that report the caller's public address, tried in order.
 *
 * One endpoint is a single point of failure in exactly the networks where people
 * need a proxy: if ipify is blocked or rate-limited, a perfectly good proxy
 * reports itself broken. Two of these return plain text, so the reply is parsed
 * loosely rather than assumed to be JSON.
 */
const EGRESS_PROBES = [
  "https://api.ipify.org?format=json",
  "https://icanhazip.com",
  "https://ifconfig.me/ip",
];

/** Pull an address out of `{"ip":"…"}` or a bare line of text. */
function parseIp(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const ip = (JSON.parse(trimmed) as { ip?: string }).ip;
      return typeof ip === "string" && ip ? ip : null;
    } catch {
      return null;
    }
  }

  // Guard against an error page: an address is short and has no spaces.
  const first = trimmed.split(/\s+/)[0];
  return /^[0-9a-f.:]{3,45}$/i.test(first) ? first : null;
}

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
    /**
     * Deliberately not the proxy's own noProxy list. A bypass rule matching the
     * probe host would send the test out directly and report *this machine's*
     * address as the egress IP — a broken proxy passing its own test.
     */
    noProxy: "",
    strictProxy: true, // Always strict during test
  };

  let lastError = "No response from any address probe";

  /**
   * One budget for the whole test, not per probe. Three 10 s attempts in a row is
   * half a minute of a spinner for a proxy that is simply hanging, and the
   * dashboard waits on this call.
   */
  const deadline = startTime + 15_000;

  for (const probe of EGRESS_PROBES) {
    const remaining = deadline - Date.now();
    if (remaining < 500) break;

    try {
      const response = await proxyFetch(
        probe,
        {
          method: "GET",
          headers: { Accept: "application/json, text/plain, */*" },
          signal: AbortSignal.timeout(Math.min(10_000, remaining)),
        },
        proxyConfig
      );

      if (!response.ok) {
        await response.text().catch(() => "");
        lastError = `HTTP ${response.status}: ${response.statusText}`;
        continue;
      }

      const egressIp = parseIp(await response.text());
      if (!egressIp) {
        lastError = `${new URL(probe).host} returned no address`;
        continue;
      }

      return { success: true, egressIp, latencyMs: Date.now() - startTime, error: null };
    } catch (error: any) {
      /**
       * Naming the probe is the useful part of a timeout, and the name alone does
       * not survive the trip: a strict proxyFetch rewraps the abort as a plain
       * Error, so a hanging proxy reported "Proxy failed (strictProxy=true): The
       * operation was aborted due to timeout" and said nothing about which host.
       */
      const message = error?.message || String(error);
      lastError =
        error?.name === "TimeoutError" || /timed? ?out/i.test(message)
          ? `Timed out reaching ${new URL(probe).host}`
          : message;
    }
  }

  return {
    success: false,
    egressIp: null,
    latencyMs: Date.now() - startTime,
    error: lastError,
  };
}
