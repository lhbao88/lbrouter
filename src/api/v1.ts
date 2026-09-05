import { Hono } from "hono";
import { validateApiKey, getAllConnections, getAllCombos, getComboByName } from "../store/repos.js";
import { getRegistryEntry, PROVIDER_MODELS } from "../providers/index.js";
import { resolveTargets } from "../strategies/resolve.js";
import type { ApiKey } from "../types.js";

type Vars = { Variables: { apiKey: ApiKey } };

const v1 = new Hono<Vars>();

// Middleware: validate API key
v1.use("*", async (c, next) => {
  // Preflight must not require credentials.
  if (c.req.method === "OPTIONS") return next();

  const authHeader = c.req.header("Authorization") || c.req.header("x-api-key");
  const key = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;

  if (!key) {
    return c.json(
      {
        error: {
          message:
            "Missing API key. Send it as 'Authorization: Bearer br_...' — create one in the dashboard under API Keys.",
          type: "authentication_error",
        },
      },
      401
    );
  }

  const apiKey = validateApiKey(key);
  if (!apiKey) {
    return c.json(
      { error: { message: "Invalid or disabled API key", type: "authentication_error" } },
      401
    );
  }

  c.set("apiKey", apiKey);
  await next();
});

// POST /v1/chat/completions
v1.post("/chat/completions", async (c) => {
  try {
    // Parsed separately from the routing work below: a body that is not JSON is
    // the client's mistake (400), not ours, and the catch-all reports 500.
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { message: "Request body must be valid JSON", type: "invalid_request_error" } },
        400
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        { error: { message: "Request body must be a JSON object", type: "invalid_request_error" } },
        400
      );
    }
    const modelStr = body.model;

    if (!modelStr || typeof modelStr !== "string") {
      return c.json(
        { error: { message: "Missing or invalid 'model' parameter", type: "invalid_request_error" } },
        400
      );
    }

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return c.json(
        { error: { message: "'messages' must be a non-empty array", type: "invalid_request_error" } },
        400
      );
    }

    const resolved = resolveTargets(modelStr);

    if (resolved.targets.length === 0) {
      return c.json(
        {
          error: {
            message: `No healthy connection available for '${modelStr}'. Check that a connection for this provider exists, is enabled, and is not in cooldown.`,
            type: "no_healthy_connection",
          },
        },
        503
      );
    }

    // Direct model — plain fallback across every key of that provider
    if (resolved.type === "direct") {
      const { executeFallback } = await import("../strategies/fallback.js");
      const result = await executeFallback(resolved.targets, body, "openai");
      return passthrough(result.response);
    }

    const combo = getComboByName(resolved.comboName!);
    if (!combo) {
      return c.json(
        { error: { message: `Combo not found: ${resolved.comboName}`, type: "invalid_request_error" } },
        404
      );
    }

    switch (combo.strategy) {
      case "fallback": {
        const { executeFallback } = await import("../strategies/fallback.js");
        const result = await executeFallback(resolved.targets, body, "openai", {
          combo: combo.name,
        });
        return passthrough(result.response);
      }

      case "round-robin": {
        const { executeRoundRobin } = await import("../strategies/roundRobin.js");
        const result = await executeRoundRobin(
          combo.name,
          resolved.targets,
          body,
          combo.stickyLimit || 1,
          "openai"
        );
        return passthrough(result.response);
      }

      case "weighted": {
        const { executeWeighted } = await import("../strategies/weighted.js");
        const result = await executeWeighted(combo.name, resolved.targets, body, "openai");
        return passthrough(result.response);
      }

      case "fusion": {
        if (!resolved.judgeTarget) {
          return c.json(
            {
              error: {
                message:
                  "Fusion needs a reachable judge model. Set 'judgeModel' on the combo and make sure its provider has a healthy connection.",
                type: "invalid_request_error",
              },
            },
            400
          );
        }
        if (body.stream) {
          return c.json(
            {
              error: {
                message:
                  "Fusion cannot stream: it must read every panel answer in full before judging. Retry with stream:false.",
                type: "invalid_request_error",
              },
            },
            400
          );
        }

        const { executeFusion } = await import("../strategies/fusion.js");
        const result = await executeFusion(
          resolved.targets,
          resolved.judgeTarget,
          body,
          combo.tuning,
          "openai"
        );
        return passthrough(result.response);
      }

      default:
        return c.json(
          { error: { message: `Unknown strategy: ${combo.strategy}`, type: "server_error" } },
          500
        );
    }
  } catch (error: any) {
    console.error("[v1/chat/completions]", error);
    return c.json(
      { error: { message: error.message || "Internal server error", type: "server_error" } },
      500
    );
  }
});

/**
 * Headers that must not be copied from the upstream response to the client.
 *
 * `fetch` has already decompressed the body, but it leaves the upstream's
 * `content-encoding` and `content-length` in place — forwarding those tells the
 * client to gunzip plain JSON and to expect the compressed byte count, so a
 * strict client errors on a response that is actually fine. The rest are
 * hop-by-hop headers that describe our connection to the upstream, not the
 * client's connection to us.
 */
const STRIPPED_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
]);

/** Forward an upstream/strategy response without re-buffering the body. */
function passthrough(response: Response): Response {
  const headers = new Headers();
  for (const [key, value] of response.headers) {
    if (!STRIPPED_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  }

  return new Response(response.body, {
    status: response.status,
    headers,
  });
}

// GET /v1/models — every routable model id, so clients can populate a picker
v1.get("/models", (c) => {
  const models: Array<{ id: string; object: string; created: number; owned_by: string }> = [];
  const seen = new Set<string>();
  const created = Math.floor(Date.now() / 1000);

  const add = (id: string, ownedBy: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    models.push({ id, object: "model", created, owned_by: ownedBy });
  };

  for (const conn of getAllConnections()) {
    if (!conn.enabled) continue;
    const entry = getRegistryEntry(conn.provider);
    if (!entry) continue;

    // Models discovered/entered on the connection win; the registry list is the
    // fallback for connections that have never been scanned.
    const list = conn.models.length > 0 ? conn.models : PROVIDER_MODELS[entry.alias] || [];
    for (const model of list) {
      add(`${entry.alias}/${model.id}`, entry.display.name);
    }
  }

  for (const combo of getAllCombos()) {
    add(`@${combo.name}`, `brouter:${combo.strategy}`);
  }

  return c.json({ object: "list", data: models });
});

export default v1;
