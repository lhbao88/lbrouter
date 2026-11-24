import type { Proxy, ProxyConfig } from "../types.js";
import { proxyFetch, resolveRoute } from "./proxyFetch.js";
import { getAllConnections } from "../store/repos.js";
import { PROVIDERS } from "../providers/index.js";

/**
 * Endpoints that report the caller's public address, tried in order.
 *
 * One endpoint is a single point of failure in exactly the networks where people
 * need a proxy: if ipify is blocked or rate-limited, a perfectly good proxy
 * reports itself broken. Two of these return plain text, so the reply is parsed
 * loosely rather than assumed to be JSON.
 *
 * **They are the easy half of the test.** They are small, heavily cached, served
 * from anycast CDNs, and reachable from almost every egress on earth — whereas
 * the hosts a connection actually talks to are one API box somewhere, reached
 * over a tunnel the proxy has to build on demand. A proxy can pass every one of
 * these and still be unable to carry a single real request, which is why
 * {@link testUpstreams} exists.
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

export interface UpstreamProbe {
  /** `hostname:port` of the upstream the connection talks to. */
  host: string;
  ok: boolean;
  latencyMs: number;
  error: string | null;
}

export interface ProxyTestResult {
  success: boolean;
  egressIp: string | null;
  latencyMs: number;
  error: string | null;
  /**
   * One entry per distinct upstream host the connections on this proxy talk to.
   *
   * Empty when no active connection uses the proxy — then the egress check is
   * all there is to say.
   */
  upstreams: UpstreamProbe[];
}

/**
 * Test proxy and return egress IP + latency, plus whether it can actually reach
 * the hosts the connections assigned to it use.
 */
export async function testProxy(proxy: Proxy): Promise<ProxyTestResult> {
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
    strictProxy: true,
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

      /**
       * The egress probe passed. That is only the first half: now check the
       * hosts real traffic goes to, through the same proxy, before telling the
       * operator this proxy is Working.
       */
      const upstreams = await testUpstreams(proxy, startTime);
      const failed = upstreams.filter((u) => !u.ok);

      return {
        success: failed.length === 0,
        egressIp,
        latencyMs: Date.now() - startTime,
        error:
          failed.length === 0
            ? null
            : `Egress works (${egressIp}), but this proxy cannot reach ${failed
                .map((u) => u.host)
                .join(", ")} — ${failed[0].error}`,
        upstreams,
      };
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
    upstreams: [],
  };
}

/** One upstream endpoint worth probing through the proxy. */
export interface UpstreamTarget {
  /** `hostname:port`, the label the dashboard shows. */
  host: string;
  /** The URL actually fetched — same scheme and port as the connection's endpoint. */
  url: string;
}

/**
 * The hosts this proxy is actually asked to carry.
 *
 * Derived from the connections assigned to it rather than probed blindly: a
 * proxy used only for one gateway has exactly one host worth checking, and
 * checking the addresses of unrelated providers would report failures nobody
 * cares about.
 *
 * Each connection's endpoint is its own Base URL when it has one (that is where
 * a compatible endpoint really lives), otherwise the registry's base or models
 * URL for its provider. The scheme is kept: a self-hosted gateway on `http://`
 * must be probed over http, or every test of it reports a TLS failure that real
 * traffic never has.
 */
export function upstreamTargetsFor(proxy: Proxy): UpstreamTarget[] {
  const targets: UpstreamTarget[] = [];
  const seen = new Set<string>();

  for (const connection of getAllConnections()) {
    if (!connection.enabled) continue;
    if (!(connection.proxyIds || []).includes(proxy.id)) continue;

    const endpoint =
      connection.baseUrl?.trim() ||
      PROVIDERS[connection.provider]?.modelsUrl ||
      PROVIDERS[connection.provider]?.baseUrl;
    if (!endpoint) continue;

    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;

    /**
     * A host this proxy's own bypass list sends direct is not carried by the
     * proxy at all — probing it through the proxy would report a failure that
     * real traffic never sees.
     */
    const route = resolveRoute(url.toString(), {
      enabled: true,
      url: proxy.url,
      type: proxy.type,
      noProxy: proxy.noProxy,
      strictProxy: true,
    });
    if (!route.proxyUrl) continue;

    const host = `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
    if (seen.has(host)) continue;
    seen.add(host);
    targets.push({ host, url: `${url.protocol}//${host}/` });
  }

  // A handful is enough to characterise the proxy without turning the test into
  // a sweep over every connection someone ever added.
  return targets.slice(0, 6);
}

/**
 * Can this proxy actually open a tunnel to each upstream host?
 *
 * The check is a plain GET through the proxy, and any HTTP answer counts — a
 * 401, a 404, a 403 from a gate that wants a coding client's User-Agent all
 * prove the request reached the host. What is being tested is the hop, not the
 * provider's opinion of an anonymous caller, so credentials and endpoint headers
 * are deliberately not sent.
 *
 * This is the half that matters. The egress probes are anycast endpoints served
 * from everywhere; `api.some-gateway.com` is one box, reached over a tunnel the
 * proxy builds per host. A proxy that whitelists what it can test, or whose
 * route to that box is broken, passes the IP check and fails every real request
 * with `UND_ERR_CONNECT_TIMEOUT` — the exact report this closes.
 */
async function testUpstreams(proxy: Proxy, startTime: number): Promise<UpstreamProbe[]> {
  const targets = upstreamTargetsFor(proxy);
  if (targets.length === 0) return [];

  const proxyConfig: ProxyConfig = {
    enabled: true,
    url: proxy.url,
    type: proxy.type,
    noProxy: "",
    strictProxy: true,
  };

  // Parallel and under one deadline: six hosts at 10 s each sequentially would
  // put a minute of spinner between the operator and the answer.
  const deadline = startTime + 30_000;

  return Promise.all(
    targets.map(async ({ host, url }): Promise<UpstreamProbe> => {
      const at = Date.now();
      const remaining = deadline - at;
      if (remaining < 500) {
        return { host, ok: false, latencyMs: 0, error: "Test budget exhausted" };
      }

      try {
        const response = await proxyFetch(
          url,
          {
            method: "GET",
            headers: { Accept: "*/*" },
            signal: AbortSignal.timeout(Math.min(10_000, remaining)),
          },
          proxyConfig
        );
        // Release the socket; only reachability was being measured.
        await response.text().catch(() => "");
        return { host, ok: true, latencyMs: Date.now() - at, error: null };
      } catch (error: any) {
        const message = error?.message || String(error);
        return {
          host,
          ok: false,
          latencyMs: Date.now() - at,
          error: /timed? ?out/i.test(message) ? `Timed out reaching ${host}` : message,
        };
      }
    })
  );
}
