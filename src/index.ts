import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { etag } from "hono/etag";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { cors } from "hono/cors";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { config, publicBaseUrl } from "./config.js";
import { getDb, closeDb } from "./store/db.js";
import { pruneUsageLogs, pruneAffinityPins } from "./store/repos.js";
import { getSettings, resolvedPublicUrl, freeTokenBudget, freeTokenWindowStart } from "./settings.js";
import v1 from "./api/v1.js";
import admin from "./api/admin.js";
import portal from "./api/portal.js";
import payments from "./api/payments.js";
import rewards from "./api/rewards.js";
import { pruneReplayState } from "./store/replayStore.js";
import { installBilling, backfillCanonicalEmails } from "./store/userRepos.js";
import { pruneEmailTokens, setLowBalanceMailHook } from "./store/userRepos.js";
import { sendLowBalance, drainBroadcastQueue, isBroadcastDraining } from "./services/mailer.js";

const app = new Hono();

/**
 * Where the dashboard lives, resolved from this module rather than the working
 * directory: `./public` only worked when the process happened to be started from
 * the project root, and `node dist/index.js` from anywhere else served nothing at
 * all. Sits beside `src/` and `dist/` alike, so one path covers both.
 */
const PUBLIC_DIR = fileURLToPath(new URL("../public", import.meta.url));

// OpenAI-compatible clients run from browsers and other origins; the /v1 surface
// is already gated by its own API keys, so a permissive CORS policy is safe here.
app.use("/v1/*", cors({ origin: "*", allowHeaders: ["Content-Type", "Authorization", "x-api-key"] }));
app.use("/api/*", cors({ origin: "*", allowHeaders: ["Content-Type", "Authorization"] }));

if (config.LOG_LEVEL === "debug") {
  app.use("*", async (c, next) => {
    const start = Date.now();
    await next();
    console.log(`${c.req.method} ${c.req.path} → ${c.res.status} (${Date.now() - start}ms)`);
  });
}

// Health check
app.get("/health", (c) => c.json({ status: "ok", version: "0.1.0" }));

// Mount API routes before static so they always win. The portal API is mounted
// under /api/portal, ahead of the admin router so its own session auth applies
// instead of the admin bearer.
app.route("/api/portal", portal);
app.route("/v1", v1);

/**
 * Online payments, mounted before the admin router so that everything under
 * /api/payments is answered here and never reaches the admin bearer check:
 * webhooks authenticate with the provider's signature, the buyer routes with a
 * portal session. The admin's own view of payments is /api/payment-orders.
 */
app.route("/api/payments", payments);

/**
 * Earn-free-tokens rewards, also mounted before the admin router: the portal
 * routes use a session, and the survey network's callback is public and
 * authenticated by its own signed hash — neither may fall through to the admin
 * bearer check.
 */
app.route("/api/rewards", rewards);

app.route("/api", admin);

/**
 * Two single-page apps share this origin. The **user portal** is the front door
 * at `/` — that is what a visitor to the domain should see — and the operator
 * **admin dashboard** lives at `/admin`.
 *
 * Asset paths are absolute and unchanged by where the HTML is served from: the
 * portal's index.html references `/app/style.css` and `/app/app.js`, and the
 * admin's references `/dashboard/*`. So the portal assets keep their own `/app/*`
 * handler (needed whether the page was opened at `/` or `/app`), the admin assets
 * come from the `public/` static handler, and only which index.html answers `/`
 * vs `/admin` changed. Both apps route internally by hash/tabs, so no server-side
 * deep-link handling is required.
 */
const PORTAL_DIR = fileURLToPath(new URL("../public/portal", import.meta.url));

/** The portal's own copy of the policy below; see `staticCacheHeaders`. */
const portalAssetCacheHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.res.status === 200 && !c.res.headers.has("cache-control")) {
    c.res.headers.set("Cache-Control", "no-cache");
  }
};

// Portal assets, addressed as /app/* by its index.html.
app.use("/app/*", portalAssetCacheHeaders);
app.use("/app/*", etag());
app.use("/app/*", serveStatic({ root: PORTAL_DIR, rewriteRequestPath: (p) => p.replace(/^\/app/, "") || "/" }));

/**
 * The landing page, with `__ORIGIN__` in its <head> replaced by the absolute
 * origin this install is actually reached on.
 *
 * og:url and og:image must be absolute URLs — a crawler given a relative one
 * drops the image, and often the whole card, which is exactly the bare
 * "lbrouter — developer portal" preview this exists to fix. The value cannot be
 * baked into the file at build time: the same file ships to every install and
 * each has its own domain, and the admin's publicUrl setting can change without
 * a restart. So it is substituted per request here, where both the settings
 * store and the request's own headers are reachable.
 *
 * The origin comes from the request (what the visitor typed, carried through a
 * proxy by X-Forwarded-Host/Proto), because that is by definition reachable;
 * resolvedPublicUrl() is the fallback for a request that arrived without a
 * usable host. It is validated rather than trusted: only a plain host[:port]
 * is accepted, so a crafted Host header cannot inject a scheme, a path or a
 * quote into the <head>.
 *
 * The rendered page is cached by origin — the file only changes on deploy —
 * and the cache is bounded, since the origin is attacker-influenced.
 */
const portalIndexCache = new Map<string, string>();
const PORTAL_INDEX_MAX = 32;

function requestOrigin(c: Context): string {
  const host = (c.req.header("x-forwarded-host") || c.req.header("host") || "").split(",")[0].trim();
  if (!/^[A-Za-z0-9.\-]+(:\d{1,5})?$/.test(host) && !/^\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/.test(host)) {
    return resolvedPublicUrl();
  }
  // Behind a TLS proxy the app's own scheme is http, so X-Forwarded-Proto wins;
  // without one the request's own scheme is the honest answer (and the only one
  // that is right on a plain-http local install).
  const forwarded = (c.req.header("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  const proto = forwarded === "https" || forwarded === "http" ? forwarded : new URL(c.req.url).protocol.replace(":", "");
  return `${proto === "https" ? "https" : "http"}://${host}`;
}

/** Render a portal HTML file for this request's origin, cached per (origin, file). */
async function servePortalPage(file: string, c: Context) {
  const origin = requestOrigin(c);
  const key = `${origin}\u0000${file}`;
  let html = portalIndexCache.get(key);
  if (!html) {
    html = (await readFile(join(PORTAL_DIR, file), "utf8")).replaceAll("__ORIGIN__", origin);
    if (portalIndexCache.size >= PORTAL_INDEX_MAX) portalIndexCache.clear();
    portalIndexCache.set(key, html);
  }
  // `c.html` re-encodes per request; hand the reader the same cached bytes a
  // static file would be served with, plus the charset the header needs.
  return c.body(html, 200, { "Content-Type": "text/html; charset=UTF-8" });
}

/** The portal is the front door: "/" and the legacy "/app" both open it. */
app.get("/", (c) => servePortalPage("index.html", c));
app.get("/app", (c) => servePortalPage("index.html", c));

// Static portal pages: docs, terms, privacy. Extensionless URLs map to the .html.
// Served through the same origin-substituting path, so their link previews carry
// an absolute og:image rather than a relative one a crawler would drop.
app.get("/docs", (c) => servePortalPage("docs.html", c));
app.get("/terms", (c) => servePortalPage("terms.html", c));
app.get("/privacy", (c) => servePortalPage("privacy.html", c));

// The admin dashboard moves to /admin (its assets stay under /dashboard/*).
app.get("/admin", serveStatic({ root: PUBLIC_DIR, rewriteRequestPath: () => "/index.html" }));
app.get("/admin/", serveStatic({ root: PUBLIC_DIR, rewriteRequestPath: () => "/index.html" }));

/**
 * Give every static asset a revalidatable cache policy.
 *
 * `serveStatic` sends no `Cache-Control` at all, so a browser re-downloads
 * app.js (236 KB) on every visit. The files keep their bare URLs — no build
 * fingerprint is added — so `no-cache` plus a strong `ETag` is the honest
 * policy: the browser keeps its copy, asks once per load, and is answered
 * `304 Not Modified` when nothing changed. That removes the re-download while
 * never serving a stale asset after a deploy.
 */
const staticCacheHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.res.status === 200 && !c.res.headers.has("cache-control")) {
    c.res.headers.set("Cache-Control", "no-cache");
  }
};

// Remaining static files (dashboard assets, favicon, …) from public/.
app.use("/*", staticCacheHeaders);
app.use("/*", etag());
app.use("/*", serveStatic({ root: PUBLIC_DIR }));

// Any unhandled throw must still return JSON — clients parse error bodies.
app.onError((error, c) => {
  console.error(`[error] ${c.req.method} ${c.req.path}:`, error);
  return c.json({ error: { message: error.message || "Internal server error" } }, 500);
});

app.notFound((c) => {
  const path = c.req.path;
  if (path.startsWith("/api") || path.startsWith("/v1")) {
    return c.json({ error: { message: `No such endpoint: ${path}` } }, 404);
  }

  /**
   * A missing file has to say so. Redirecting everything to "/" answered a
   * request for a stylesheet or a script with the dashboard's HTML, so the
   * browser reported a MIME-type error and never mentioned the missing file —
   * and when "/" itself was missing, the redirect pointed at itself and the
   * browser gave up after a dozen hops. Only extensionless paths, which are
   * deep links into the single-page dashboard, are worth redirecting.
   */
  if (path === "/" || /\.[a-z0-9]+$/i.test(path)) {
    return c.text(`Not found: ${path}\n\nDashboard files are expected in ${PUBLIC_DIR}\n`, 404);
  }
  return c.redirect("/");
});

let server: ReturnType<typeof serve> | null = null;
let server6: ReturnType<typeof serve> | null = null;
let pruneTimer: ReturnType<typeof setInterval> | null = null;
let replayTimer: ReturnType<typeof setInterval> | null = null;
let broadcastTimer: ReturnType<typeof setInterval> | null = null;
let shuttingDown = false;

/**
 * Stop listening, let what is in flight finish, then close the database.
 *
 * Bounded on purpose: `close()` waits for every connection to end, and a browser
 * holding a keep-alive socket or a client reading a stream would otherwise leave
 * Ctrl+C hanging indefinitely. Idle sockets are dropped at once, in-flight ones
 * get a few seconds, and a second signal exits immediately.
 */
function shutdown(signal: string) {
  if (shuttingDown) {
    console.log(`\n${signal} again — exiting now.`);
    process.exit(130);
  }
  shuttingDown = true;
  console.log(`\n${signal} received — shutting down...`);

  if (pruneTimer) clearInterval(pruneTimer);
  if (replayTimer) clearInterval(replayTimer);
  if (broadcastTimer) clearInterval(broadcastTimer);

  const finish = () => {
    closeDb();
    process.exit(0);
  };

  let pending = 0;
  for (const listener of [server, server6]) {
    if (!listener) continue;
    pending++;
    (listener as any).closeIdleConnections?.();
    listener.close(() => {
      if (--pending === 0) finish();
    });
  }

  if (pending === 0) finish();
  else setTimeout(finish, 3000);
}

/**
 * Trim the usage log to the configured retention window.
 *
 * Runs at startup and daily thereafter. The timer is unref'd so it never keeps
 * the process alive on its own — a pending 24-hour handle would otherwise delay
 * shutdown and hold every test runner open.
 */
function startUsagePruning(): void {
  const prune = () => {
    try {
      const days = getSettings().usageRetentionDays;
      const removed = pruneUsageLogs(days);
      if (removed > 0) {
        console.log(`[usage] Pruned ${removed} log rows older than ${days} days`);
      }
    } catch (error: any) {
      console.warn(`[usage] Prune failed: ${error.message}`);
    }
  };

  prune();
  pruneTimer = setInterval(prune, 24 * 60 * 60 * 1000);
  pruneTimer.unref?.();

  /**
   * Replay state expires on its own schedule, and much faster than a usage log:
   * a thought signature belongs to a conversation being continued right now, so
   * its window is hours rather than days. Swept on the same timer at a higher
   * frequency would be wasted work; swept hourly it keeps the table near its
   * live size instead of letting a day's expiry pile up.
   */
  const sweepReplay = () => {
    try {
      const removed = pruneReplayState();
      if (removed > 0) console.log(`[replay] Pruned ${removed} expired state rows`);
      // Verification codes and reset tokens share the same short lifetime, so
      // sweep them on the same hourly pass.
      const tokens = pruneEmailTokens();
      if (tokens > 0) console.log(`[mail] Pruned ${tokens} expired email tokens`);
      // Conversation pins outlive the process on purpose; rows no turn could
      // load any more (past an hour) are just growth — see `migration036`.
      pruneAffinityPins();
    } catch (error: any) {
      console.warn(`[replay] Prune failed: ${error.message}`);
    }
  };

  sweepReplay();
  replayTimer = setInterval(sweepReplay, 60 * 60 * 1000);
  replayTimer.unref?.();
}

/**
 * Keep the broadcast queue moving across day boundaries.
 *
 * A broadcast larger than the relay's daily allowance leaves the rest of its
 * rows pending until after midnight. Nothing else would wake them: the drainer
 * only runs when a new broadcast is queued or an admin asks, and a queue that
 * only advances on those two events would sit still for weeks on an idle
 * install. A fifteen-minute tick is cheap (it is a no-op when nothing is
 * pending) and catches the reset promptly at whatever local midnight applies.
 */
function startBroadcastDrainer(): void {
  const tick = () => {
    // A drain already in flight — a large broadcast still sending — is left
    // alone; the loop is guarded, and starting another would just log noise.
    if (isBroadcastDraining()) return;
    void drainBroadcastQueue()
      .then((result) => {
        if (result.sent || result.failed || result.retried) {
          console.log(
            `[mail] Broadcast queue: ${result.sent} sent, ${result.failed} failed, ` +
              `${result.retried} left for a later allowance`
          );
        }
      })
      .catch((error: any) => console.warn(`[mail] Broadcast drain failed: ${error.message}`));
  };

  // A tick at startup picks up anything a previous process left unsent, then
  // every quarter hour.
  tick();
  broadcastTimer = setInterval(tick, 15 * 60 * 1000);
  broadcastTimer.unref?.();
}

/**
 * Bind the sockets and install process-level handlers.
 *
 * Kept out of module scope so `import`ing this file only builds the Hono app.
 * A top-level `serve()` meant every test that wanted `app.request(...)` also
 * took the port — which fails outright when the dev server already holds it,
 * and installs an `uncaughtException` handler that exits the test process.
 */
export function start(): void {
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // A crash that leaves the DB handle open corrupts WAL state; log and exit clean.
  process.on("uncaughtException", (error) => {
    console.error("[fatal] Uncaught exception:", error);
    closeDb();
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[warn] Unhandled rejection:", reason);
  });

  // Initialize database (runs migrations)
  getDb();
  // Fill the canonical email key for accounts that predate migration 039, so the
  // one-mailbox duplicate guard can match them. No-op once every row is keyed.
  backfillCanonicalEmails();
  // Wire the wallet-debit hook into the usage-logging path, and tell it how to
  // read the operator's free-token cap — settings.ts imports userRepos, so the
  // join has to happen here rather than by import.
  installBilling({
    freeTokenBudget: () => {
      const budget = freeTokenBudget();
      return budget ? { limit: budget.limit, windowStart: freeTokenWindowStart(budget.period) } : null;
    },
  });
  // Wire the low-balance alert email so a wallet dip can notify the user.
  setLowBalanceMailHook((to, balanceUsd, thresholdUsd, locale) =>
    sendLowBalance(to, balanceUsd, thresholdUsd, locale)
  );
  startUsagePruning();
  startBroadcastDrainer();

  server = serve(
    {
      fetch: app.fetch,
      hostname: config.HOST,
      port: config.PORT,
    },
    (info) => {
      // The reachable origin, not the bind address: with HOST=0.0.0.0 the latter
      // prints a URL nothing can open, and PUBLIC_URL would be ignored entirely.
      const base = publicBaseUrl();
      console.log(`\n✓ lbrouter listening on ${info.address}:${info.port}`);
      console.log(`  Dashboard:      ${base}/`);
      console.log(`  OpenAI base:    ${base}/v1`);
      console.log(`  Data directory: ${config.DATA_DIR}`);
      console.log(`  Log level:      ${config.LOG_LEVEL}\n`);
    }
  );

  /**
   * A failed bind arrives as an event, not a throw: `serve()` returns before
   * `listen()` reports anything. Without this handler the error reached the
   * uncaughtException hook above and printed a stack trace for what is almost
   * always one thing — the port is taken.
   */
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.error(`\nFATAL: port ${config.PORT} is already in use.`);
      console.error("lbrouter may already be running. Stop it, or set PORT to a free port.");
    } else if (error.code === "EACCES") {
      console.error(`\nFATAL: not allowed to bind ${config.HOST}:${config.PORT}.`);
      console.error("Ports below 1024 need elevated privileges — set PORT to something higher.");
    } else {
      console.error(`\nFATAL: could not listen on ${config.HOST}:${config.PORT}: ${error.message}`);
    }
    closeDb();
    process.exit(1);
  });

  /**
   * "localhost" resolves to ::1 before 127.0.0.1 on Windows and on Node 18+, so a
   * server bound only to the IPv4 loopback refuses connections from a browser
   * typing http://localhost:PORT. Bind the IPv6 loopback too — still loopback
   * only, so nothing is exposed to the network.
   */
  if (config.HOST === "127.0.0.1") {
    const ipv6 = serve({ fetch: app.fetch, hostname: "::1", port: config.PORT });
    server6 = ipv6;
    // Optional, so a host without IPv6 loses http://localhost and nothing else.
    // This has to be an error listener rather than a try/catch: the bind fails
    // asynchronously, so the old catch never ran and a missing ::1 took the whole
    // process down through the uncaughtException hook.
    ipv6.on("error", (error: NodeJS.ErrnoException) => {
      console.warn(
        `[warn] IPv6 loopback not bound (${error.code || error.message}); ` +
          `use http://127.0.0.1:${config.PORT} if http://localhost fails.`
      );
      if (server6 === ipv6) server6 = null;
    });
  }
}

// Only listen when run as the program, not when imported by a test or script.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start();
}

export { app, server, server6 };
