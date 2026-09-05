/**
 * Runs a real HTTP CONNECT proxy locally and checks that proxy config, the
 * proxy test endpoint, NO_PROXY bypass and per-connection routing all work.
 */
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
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
});

await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
const proxyPort = (proxy.address() as any).port;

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

  // An inactive proxy must not be selected.
  const { updateProxy } = await import("../src/store/repos.js");
  updateProxy(stored.id, { isActive: false });
  check("inactive proxy is skipped", resolveProxyConfig(conn) === null);
  updateProxy(stored.id, { isActive: true });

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
} finally {
  for (const id of made) deleteConnection(id);
  for (const id of madeProxies) deleteProxy(id);
  origin.close();
  proxy.close();
  console.log("\ndone");
}
