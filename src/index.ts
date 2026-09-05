import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { cors } from "hono/cors";
import { pathToFileURL } from "node:url";
import { config, publicBaseUrl } from "./config.js";
import { getDb, closeDb } from "./store/db.js";
import { pruneUsageLogs } from "./store/repos.js";
import { getSettings } from "./settings.js";
import v1 from "./api/v1.js";
import admin from "./api/admin.js";

const app = new Hono();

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

// Mount API routes before static so they always win
app.route("/v1", v1);
app.route("/api", admin);

// Dashboard
app.use("/*", serveStatic({ root: "./public" }));

// Any unhandled throw must still return JSON — clients parse error bodies.
app.onError((error, c) => {
  console.error(`[error] ${c.req.method} ${c.req.path}:`, error);
  return c.json({ error: { message: error.message || "Internal server error" } }, 500);
});

app.notFound((c) =>
  c.req.path.startsWith("/api") || c.req.path.startsWith("/v1")
    ? c.json({ error: { message: `No such endpoint: ${c.req.path}` } }, 404)
    : c.redirect("/")
);

function shutdown(signal: string) {
  console.log(`\n${signal} received — shutting down...`);
  try {
    server?.close();
    server6?.close();
  } catch {
    // Already closed — nothing to do.
  }
  if (pruneTimer) clearInterval(pruneTimer);
  closeDb();
  process.exit(0);
}

let server: ReturnType<typeof serve> | null = null;
let server6: ReturnType<typeof serve> | null = null;
let pruneTimer: ReturnType<typeof setInterval> | null = null;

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
  startUsagePruning();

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
      console.log(`\n✓ brouter listening on ${info.address}:${info.port}`);
      console.log(`  Dashboard:      ${base}/`);
      console.log(`  OpenAI base:    ${base}/v1`);
      console.log(`  Data directory: ${config.DATA_DIR}`);
      console.log(`  Log level:      ${config.LOG_LEVEL}\n`);
    }
  );

  /**
   * "localhost" resolves to ::1 before 127.0.0.1 on Windows and on Node 18+, so a
   * server bound only to the IPv4 loopback refuses connections from a browser
   * typing http://localhost:PORT. Bind the IPv6 loopback too — still loopback
   * only, so nothing is exposed to the network.
   */
  if (config.HOST === "127.0.0.1") {
    try {
      server6 = serve({ fetch: app.fetch, hostname: "::1", port: config.PORT });
    } catch (error: any) {
      console.warn(`[warn] Could not bind IPv6 loopback: ${error.message}`);
    }
  }
}

// Only listen when run as the program, not when imported by a test or script.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start();
}

export { app, server, server6 };
