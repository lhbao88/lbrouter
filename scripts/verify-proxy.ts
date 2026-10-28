/**
 * Runs a real HTTP CONNECT proxy and a real SOCKS5 proxy locally, then checks
 * that proxy config, the proxy test endpoint, NO_PROXY bypass and
 * per-connection routing all work.
 */
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createTcpServer, type Socket } from "node:net";
import { createProxy, deleteProxy, getAllProxies, createConnection, deleteConnection, getAllConnections } from "../src/store/repos.js";
import { resolveProxyConfig } from "../src/net/resolveProxy.js";
import { proxyFetch } from "../src/net/proxyFetch.js";

function check(name: string, pass: boolean, extra = "") {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!pass) process.exitCode = 1;
}

// ── an origin server to reach through the proxy ─────────────────────────────
let originHits = 0;
const origin = createServer((req, res) => {
  originHits++;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, via: req.headers["x-via"] || "direct", url: req.url }));
});
await new Promise<void>((r) => origin.listen(0, "127.0.0.1", () => r()));
const originPort = (origin.address() as any).port;

// ── a forward proxy that logs what it proxies ─────────────────────────────
let proxyHits = 0;
const proxy = createServer((req, res) => {
  proxyHits++;
  // Absolute-form request URI — forward it upstream.
  const target = new URL(req.url!);
  const upstream = httpRequest(
    {
      host: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: req.method,
      headers: { ...req.headers, "x-via": "proxy" },
    },
    (up) => {
      res.writeHead(up.statusCode || 200, up.headers);
      up.pipe(res);
    }
  );
  upstream.on("error", (e) => {
    res.writeHead(502);
    res.end(String(e));
  });
  req.pipe(upstream);
});

// CONNECT support so HTTPS through the proxy would also work.
// undici's ProxyAgent tunnels even plain HTTP, so in practice this is the path
// every proxied request takes — the absolute-form handler above stays unused.
let connectHits = 0;
proxy.on("connect", (req, socket) => {
  proxyHits++;
  connectHits++;
  const [host, port] = req.url!.split(":");
  const target = netConnect(Number(port) || 443, host, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    target.pipe(socket);
    socket.pipe(target);
  });
  target.on("error", () => socket.destroy());
  // A tunnel is two sockets; pipe() only forwards a clean end, so without this
  // the upstream half survives its client and the script never exits.
  socket.on("close", () => target.destroy());
});

await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
const proxyPort = (proxy.address() as any).port;

// ── a real SOCKS5 proxy ─────────────────────────────────────────────────────
// Small enough to write out: greet, accept "no auth", read one CONNECT request,
// dial it, pipe. Enough to prove the tunnel and, more importantly, that one
// cached agent can reach two different hosts.
let socksHits = 0;
const socksTargets: string[] = [];
// Every raw socket this script accepts, so it can tear them down and exit:
// net.Server has no closeAllConnections() of its own, and a socket nobody
// answered is a socket nobody else will close either.
const openSockets: Socket[] = [];
const socks = createTcpServer((client) => {
  let stage: "greeting" | "request" | "piping" = "greeting";
  let buffer = Buffer.alloc(0);

  openSockets.push(client);
  client.on("error", () => client.destroy());

  client.on("data", (chunk) => {
    if (stage === "piping") return;
    buffer = Buffer.concat([buffer, chunk]);

    if (stage === "greeting") {
      if (buffer.length < 2) return;
      const methods = buffer[1];
      if (buffer.length < 2 + methods) return;
      buffer = buffer.subarray(2 + methods);
      client.write(Buffer.from([0x05, 0x00])); // no authentication
      stage = "request";
    }

    if (stage === "request") {
      if (buffer.length < 5) return;
      const atyp = buffer[3];
      let host: string;
      let offset: number;

      if (atyp === 0x01) {
        if (buffer.length < 10) return;
        host = Array.from(buffer.subarray(4, 8)).join(".");
        offset = 8;
      } else if (atyp === 0x03) {
        const len = buffer[4];
        if (buffer.length < 5 + len + 2) return;
        host = buffer.subarray(5, 5 + len).toString();
        offset = 5 + len;
      } else {
        client.destroy();
        return;
      }

      const port = buffer.readUInt16BE(offset);
      buffer = buffer.subarray(offset + 2);
      socksHits++;
      socksTargets.push(`${host}:${port}`);

      const upstream = netConnect(port, host, () => {
        // success, bound address 0.0.0.0:0 — clients ignore it for CONNECT
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        stage = "piping";
        if (buffer.length) upstream.write(buffer);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => {
        client.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        client.destroy();
      });
      openSockets.push(upstream);
      client.on("close", () => upstream.destroy());
    }
  });
});
await new Promise<void>((r) => socks.listen(0, "127.0.0.1", () => r()));
const socksPort = (socks.address() as any).port;

// A second origin, so one cached SOCKS agent has to reach two different hosts.
let origin2Hits = 0;
const origin2 = createServer((req, res) => {
  origin2Hits++;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, which: "second", url: req.url }));
});
await new Promise<void>((r) => origin2.listen(0, "127.0.0.1", () => r()));
const origin2Port = (origin2.address() as any).port;

const made: string[] = [];
const madeProxies: string[] = [];

try {
  // ── proxyFetch honours the proxy ──
  proxyHits = 0;
  originHits = 0;
  const viaProxy = await proxyFetch(
    `http://127.0.0.1:${originPort}/hello`,
    { method: "GET" },
    { enabled: true, url: `http://127.0.0.1:${proxyPort}`, type: "http", noProxy: "", strictProxy: true }
  );
  const body: any = await viaProxy.json();
  check("request reaches origin through proxy", body.ok === true);
  check("proxy actually handled it", proxyHits > 0, `${proxyHits} proxy hits`);
  check("it went through a CONNECT tunnel", connectHits > 0, `${connectHits} tunnels`);
  check("origin still served the request", originHits > 0 && body.url === "/hello", `hits=${originHits} url=${body.url}`);

  // ── direct fetch bypasses it ──
  proxyHits = 0;
  const direct = await proxyFetch(`http://127.0.0.1:${originPort}/direct`, { method: "GET" }, null);
  const dbody: any = await direct.json();
  check("null proxy config goes direct", dbody.via === "direct" && proxyHits === 0, `proxyHits=${proxyHits}`);

  // ── NO_PROXY bypass ──
  proxyHits = 0;
  const bypassed = await proxyFetch(
    `http://127.0.0.1:${originPort}/bypass`,
    { method: "GET" },
    { enabled: true, url: `http://127.0.0.1:${proxyPort}`, type: "http", noProxy: "127.0.0.1", strictProxy: true }
  );
  const bbody: any = await bypassed.json();
  check("NO_PROXY bypasses the proxy", bbody.via === "direct" && proxyHits === 0, `via=${bbody.via} hits=${proxyHits}`);

  // ── stored proxy + connection wiring ──
  for (const p of getAllProxies()) if (p.name?.startsWith("verify-")) deleteProxy(p.id);

  // Deliberately omit noProxy/testStatus/etc — createProxy must default them
  // rather than hit a NOT NULL constraint.
  const stored = createProxy({
    name: "verify-local",
    url: `http://127.0.0.1:${proxyPort}`,
    type: "http",
  });
  madeProxies.push(stored.id);
  check("createProxy defaults NOT NULL columns", stored.noProxy === "" && stored.isActive === true && stored.testStatus === "unknown");
  check("proxy persisted", !!getAllProxies().find((p) => p.id === stored.id));

  for (const c of getAllConnections()) if (c.label === "verify-proxied") deleteConnection(c.id);
  const conn = createConnection({
    provider: "groq",
    label: "verify-proxied",
    authType: "apikey",
    credentials: { apiKey: "k" },
    proxyIds: [stored.id],
    proxyStrategy: "round-robin",
  });
  made.push(conn.id);

  const resolved = resolveProxyConfig(conn);
  check("connection resolves its proxy", resolved?.url === `http://127.0.0.1:${proxyPort}`, String(resolved?.url));
  check("resolved config is enabled", resolved?.enabled === true);

  // Strategy "none" still uses the first *active* proxy — going direct means
  // attaching no proxies at all.
  const conn2 = createConnection({
    provider: "groq",
    label: "verify-direct",
    authType: "apikey",
    credentials: { apiKey: "k" },
    proxyIds: [stored.id],
    proxyStrategy: "none",
  });
  made.push(conn2.id);
  check("strategy 'none' uses the first proxy", resolveProxyConfig(conn2)?.url === `http://127.0.0.1:${proxyPort}`);

  // No proxies attached is the only way to force a direct connection.
  const conn3 = createConnection({
    provider: "groq",
    label: "verify-noproxy",
    authType: "apikey",
    credentials: { apiKey: "k" },
  });
  made.push(conn3.id);
  check("no proxies attached resolves to direct", resolveProxyConfig(conn3) === null);

  // ── a pinned connection whose proxies are all switched off ──
  // This resolved to null, which proxyFetch reads as "no proxy preference" and
  // turns into a direct request: flipping a proxy inactive quietly took the
  // connection off it and sent traffic from this host's own address — the one
  // outcome strictProxy exists to prevent, and it defaults to true.
  const { updateProxy } = await import("../src/store/repos.js");
  updateProxy(stored.id, { isActive: false });

  const unusable = resolveProxyConfig(conn);
  check("inactive proxy no longer resolves to direct", unusable !== null);
  check("it reports itself unavailable", unusable?.unavailable === true);
  check("an unavailable config carries no URL", unusable?.url === "");
  check("an unavailable config stays strict", unusable?.strictProxy === true);

  originHits = 0;
  let refused = "";
  try {
    await proxyFetch(`http://127.0.0.1:${originPort}/leak`, { method: "GET" }, unusable!);
  } catch (error: any) {
    refused = error?.message || String(error);
  }
  check("strict + unavailable refuses to send", /no usable proxy/i.test(refused), refused.slice(0, 90));
  check("the refused request never reached the origin", originHits === 0, `hits=${originHits}`);

  // Non-strict is the explicit opt-in to that fallback, and it still has to work.
  const lax = await proxyFetch(
    `http://127.0.0.1:${originPort}/lax`,
    { method: "GET" },
    { ...unusable!, strictProxy: false }
  );
  check("non-strict + unavailable falls back to direct", ((await lax.json()) as any).via === "direct");

  // A deleted proxy row is the same situation and must not read as "direct".
  const ghost = createConnection({
    provider: "groq",
    label: "verify-ghost",
    authType: "apikey",
    credentials: { apiKey: "k" },
    proxyIds: ["proxy-that-was-deleted"],
  });
  made.push(ghost.id);
  const ghostCfg = resolveProxyConfig(ghost);
  check("a missing proxy row is unavailable, not direct", ghostCfg?.unavailable === true && ghostCfg?.strictProxy === true);

  updateProxy(stored.id, { isActive: true });
  check("re-enabling the proxy puts it back in service", resolveProxyConfig(conn)?.url === `http://127.0.0.1:${proxyPort}`);

  // ── an account login never rotates its egress ──
  // A second proxy to rotate to, so a "none" that silently fell through to
  // round-robin would be observable as the wrong URL.
  const stored2 = createProxy({
    name: "verify-local-2",
    url: `http://127.0.0.1:${proxyPort}`,
    type: "http",
  });
  madeProxies.push(stored2.id);

  const oauthRR = createConnection({
    provider: "grokcli",
    label: "verify-oauth-rr",
    authType: "oauth",
    credentials: { accessToken: "t" },
    proxyIds: [stored.id, stored2.id],
    proxyStrategy: "round-robin",
  });
  made.push(oauthRR.id);
  // Whatever the stored strategy says, an oauth connection resolves round-robin
  // to its first active proxy rather than cycling IPs per request — one account
  // appearing from a new address every second is the abuse signal, not the fix.
  const o1 = resolveProxyConfig(oauthRR);
  const o2 = resolveProxyConfig(oauthRR);
  const o3 = resolveProxyConfig(oauthRR);
  check(
    "oauth connections ignore round-robin (stay on one proxy)",
    o1?.url === stored.url && o2?.url === stored.url && o3?.url === stored.url,
    `${o1?.url} ${o2?.url} ${o3?.url}`
  );
  check("oauth connection is pinned by default", oauthRR.proxyPinned === true);

  // An api-key connection created the same way still rotates.
  const apikeyRR = createConnection({
    provider: "groq",
    label: "verify-apikey-rr",
    authType: "apikey",
    credentials: { apiKey: "k" },
    proxyIds: [stored.id, stored2.id],
    proxyStrategy: "round-robin",
  });
  made.push(apikeyRR.id);
  check(
    "api-key connections still rotate",
    resolveProxyConfig(apikeyRR)?.url === stored.url &&
      resolveProxyConfig(apikeyRR)?.url === stored2.url,
    "round-robin untouched for api-key"
  );
  check("api-key connection is not pinned by default", apikeyRR.proxyPinned === false);

  // ── a pinned connection is strict even when its proxy is not ──
  // The per-proxy `strictProxy` toggle exists to let *one* connection ride out a
  // down proxy; a pin overrides it, because falling back to this host is exactly
  // what the pin is for.
  const laxProxy = createProxy({
    name: "verify-lax",
    url: `http://127.0.0.1:${proxyPort}`,
    type: "http",
    strictProxy: false,
  });
  madeProxies.push(laxProxy.id);
  const pinnedLax = createConnection({
    provider: "grokcli",
    label: "verify-pinned-lax",
    authType: "oauth",
    credentials: { accessToken: "t" },
    proxyIds: [laxProxy.id],
  });
  made.push(pinnedLax.id);
  updateProxy(laxProxy.id, { isActive: false });
  const pinnedCfg = resolveProxyConfig(pinnedLax);
  check("a pinned connection stays strict even on a lax proxy", pinnedCfg?.strictProxy === true);
  updateProxy(laxProxy.id, { isActive: true });
  check("a pinned connection is strict on the live hop too", resolveProxyConfig(pinnedLax)?.strictProxy === true);

  // ── SOCKS5: one cached agent, many destinations ──
  const { getSocksAgent, clearSocksAgents } = await import("../src/net/socks.js");
  const { closeDispatcher } = await import("../src/net/dispatchers.js");
  clearSocksAgents();
  socksHits = 0;
  socksTargets.length = 0;
  originHits = 0;
  origin2Hits = 0;

  const socksCfg = {
    enabled: true,
    url: `socks5://127.0.0.1:${socksPort}`,
    type: "socks5" as const,
    noProxy: "",
    strictProxy: true,
  };

  const s1: any = await (
    await proxyFetch(`http://127.0.0.1:${originPort}/socks-1`, { method: "GET" }, socksCfg)
  ).json();
  check("SOCKS5 tunnel reaches the origin", s1.ok === true && s1.url === "/socks-1", JSON.stringify(s1));
  check("the SOCKS proxy handled it", socksHits > 0, `${socksHits} tunnel(s) → ${socksTargets.join(", ")}`);

  const agentA = getSocksAgent(socksCfg.url);
  check("the SOCKS agent is cached, not rebuilt per request", agentA === getSocksAgent(socksCfg.url));

  // The destination used to be baked into the agent when it was created, so a
  // second host reached through the same agent landed on the first one.
  const s2: any = await (
    await proxyFetch(`http://127.0.0.1:${origin2Port}/socks-2`, { method: "GET" }, socksCfg)
  ).json();
  check("a second host reaches the second origin", s2.which === "second" && s2.url === "/socks-2", JSON.stringify(s2));
  check("each origin was hit once", originHits === 1 && origin2Hits === 1, `first=${originHits} second=${origin2Hits}`);
  check(
    "the SOCKS proxy saw both destinations",
    socksTargets.some((t) => t.endsWith(`:${originPort}`)) && socksTargets.some((t) => t.endsWith(`:${origin2Port}`)),
    socksTargets.join(", ")
  );

  // Editing or deleting a proxy releases its agent, whichever kind it is.
  closeDispatcher(socksCfg.url);
  check("closing a dispatcher releases the SOCKS agent too", getSocksAgent(socksCfg.url) !== agentA);

  let socksErr = "";
  try {
    await proxyFetch(
      `http://127.0.0.1:${originPort}/socks-dead`,
      { method: "GET" },
      { ...socksCfg, url: "socks5://127.0.0.1:1" }
    );
  } catch (error: any) {
    socksErr = error?.message || String(error);
  }
  check("an unreachable SOCKS proxy fails loudly under strictProxy", /proxy .*failed/i.test(socksErr), socksErr.slice(0, 90));

  // ── the proxy test endpoint ──
  const { testProxy } = await import("../src/net/proxyTest.js");
  const result = await testProxy(stored);
  check("proxy test reports a result", typeof result.success === "boolean", JSON.stringify(result).slice(0, 140));

  // ── an unreachable proxy must fail, not hang ──
  const dead = createProxy({
    name: "verify-dead",
    url: "http://127.0.0.1:1",
    type: "http",
  });
  madeProxies.push(dead.id);
  const deadResult = await testProxy(dead);
  check("unreachable proxy fails cleanly", deadResult.success === false, String(deadResult.error).slice(0, 80));

  // A bypass rule matching the probe host would send the test out directly and
  // report *this machine's* address as the proxy's egress IP — a broken proxy
  // passing its own test. The test has to ignore the proxy's own noProxy list.
  // Checked by watching our local proxy: bypassed, it would see nothing at all.
  const bypassAll = createProxy({
    name: "verify-bypass-all",
    url: `http://127.0.0.1:${proxyPort}`,
    type: "http",
    noProxy: "*",
  });
  madeProxies.push(bypassAll.id);
  connectHits = 0;
  // Same URL as the proxy just tested, so its agent still holds an open tunnel —
  // drop it, or a reused keep-alive socket makes the CONNECT unobservable.
  closeDispatcher(bypassAll.url);
  await testProxy(bypassAll);
  check("proxy test ignores the proxy's own noProxy list", connectHits > 0, `${connectHits} CONNECT attempt(s)`);

  // ── a proxy that accepts and never answers must not hang the dashboard ──
  // One budget covers the whole test, so three 10 s probes cannot add up to
  // half a minute of spinner. Costs ~15 s of wall clock to prove.
  const blackhole = createTcpServer((socket) => {
    // Accept, answer nothing — and keep the socket so it can be torn down: an
    // unanswered CONNECT is exactly the socket nobody else is holding.
    openSockets.push(socket);
  });
  await new Promise<void>((r) => blackhole.listen(0, "127.0.0.1", () => r()));
  const stalled = createProxy({
    name: "verify-blackhole",
    url: `http://127.0.0.1:${(blackhole.address() as any).port}`,
    type: "http",
  });
  madeProxies.push(stalled.id);
  const stalledAt = Date.now();
  const stalledResult = await testProxy(stalled);
  const stalledMs = Date.now() - stalledAt;
  blackhole.close();
  closeDispatcher(stalled.url);
  check("a stalled proxy fails instead of hanging", stalledResult.success === false);
  check("it says it timed out", /timed out/i.test(String(stalledResult.error)), String(stalledResult.error).slice(0, 90));
  check("the whole test stays inside one budget", stalledMs < 20_000, `${stalledMs}ms`);
} finally {
  for (const id of made) deleteConnection(id);
  for (const id of madeProxies) deleteProxy(id);

  /**
   * Every socket has to go, or the script prints its results and then sits there:
   * the cached agents hold tunnels open, the direct fetches left keep-alive
   * sockets on undici's global agent, and a listening server that closes still
   * keeps its established connections.
   */
  const { clearDispatchers } = await import("../src/net/dispatchers.js");
  const { getGlobalDispatcher } = await import("undici");
  clearDispatchers();
  await getGlobalDispatcher().close().catch(() => {});
  for (const server of [origin, origin2, proxy]) {
    server.closeAllConnections?.();
    server.close();
  }
  for (const socket of openSockets) socket.destroy();
  socks.close();
  console.log("\ndone");
}
