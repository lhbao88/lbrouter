import { Hono } from "hono";
import { validateApiKey, getAllConnections, getAllCombos, getComboByName } from "../store/repos.js";
import type { ApiKeyRejection } from "../store/repos.js";
import { getRegistryEntry, PROVIDER_MODELS } from "../providers/index.js";
import { resolveTargets, ModelResolutionError } from "../strategies/resolve.js";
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

  const result = validateApiKey(key);
  if (!result) {
    return c.json(
      { error: { message: "Invalid API key", type: "authentication_error" } },
      401
    );
  }

  // A disabled or expired key is an auth failure (401); a key that has run out
  // of its request/token budget is a rate-limit failure (429) — the credential
  // is valid, it has just spent its allowance.
  if (result.rejection) {
    const { message, type, status } = REJECTION_RESPONSES[result.rejection];
    return c.json({ error: { message, type } }, status);
  }

  c.set("apiKey", result.apiKey);
  await next();
});

/** How each key-level rejection reads to the client. */
const REJECTION_RESPONSES: Record<
  ApiKeyRejection,
  { message: string; type: string; status: 401 | 429 }
> = {
  disabled: { message: "This API key is disabled.", type: "authentication_error", status: 401 },
  expired: { message: "This API key has expired.", type: "authentication_error", status: 401 },
  request_limit: {
    message: "This API key has reached its request limit.",
    type: "rate_limit_error",
    status: 429,
  },
  token_limit: {
    message: "This API key has reached its token limit.",
    type: "rate_limit_error",
    status: 429,
  },
};

/**
 * Enforce a key's model/combo scope against a resolved request.
 *
 * A key with no scope (both lists empty) allows everything. Once either list is
 * set the key is restricted: a combo request must name an allowed combo, and a
 * direct/bare request must resolve to a model in `allowedModels` — matched on
 * the `alias/model-id` form the picker stores, so `openai/gpt-4o` and the bare
 * `gpt-4o` a client sent both check against the same value.
 *
 * Returns an error message if the request is out of scope, or null if allowed.
 */
function scopeViolation(
  apiKey: ApiKey,
  resolved: { type: "direct" | "combo"; comboName?: string; targets: Array<{ provider: string; model: string }> }
): string | null {
  const hasScope = apiKey.allowedModels.length > 0 || apiKey.allowedCombos.length > 0;
  if (!hasScope) return null;

  if (resolved.type === "combo") {
    if (apiKey.allowedCombos.includes(resolved.comboName ?? "")) return null;
    return `This API key is not allowed to use combo '@${resolved.comboName}'.`;
  }

  // Direct/bare: allow if any resolved target matches an allowed model, by
  // either its canonical alias form or the bare id the client may have sent.
  const allowed = new Set(apiKey.allowedModels);
  for (const target of resolved.targets) {
    const entry = getRegistryEntry(target.provider);
    const aliasForm = `${entry?.alias ?? target.provider}/${target.model}`;
    if (allowed.has(aliasForm) || allowed.has(target.model)) return null;
  }
  return "This API key is not allowed to use this model.";
}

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

    /**
     * A model name the caller got wrong is a 4xx, not a 5xx.
     *
     * Every resolution failure used to reach the catch-all below and come back as
     * "Internal server error" — which also tells an SDK to retry a request that
     * can never succeed.
     */
    let resolved;
    try {
      resolved = resolveTargets(modelStr);
    } catch (error: any) {
      if (error instanceof ModelResolutionError) {
        return c.json(
          { error: { message: error.message, type: "invalid_request_error", param: "model" } },
          error.status
        );
      }
      throw error;
    }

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

    /**
     * A scoped key may only reach the models or combos it was granted. Checked
     * after resolution so a bare id the client sent is matched against what it
     * actually resolves to, not just its literal spelling.
     */
    const apiKey = c.get("apiKey");
    const violation = apiKey ? scopeViolation(apiKey, resolved) : null;
    if (violation) {
      return c.json({ error: { message: violation, type: "permission_error" } }, 403);
    }

    /**
     * Every usage row is attributed to the key that made the request, so spend
     * can be traced back to the app that caused it.
     */
    const apiKeyId = apiKey?.id ?? null;

    // Direct model — plain fallback across every key of that provider
    if (resolved.type === "direct") {
      const { executeFallback } = await import("../strategies/fallback.js");
      const result = await executeFallback(resolved.targets, body, "openai", { apiKeyId });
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
          apiKeyId,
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
          "openai",
          { apiKeyId }
        );
        return passthrough(result.response);
      }

      case "weighted": {
        const { executeWeighted } = await import("../strategies/weighted.js");
        const result = await executeWeighted(combo.name, resolved.targets, body, "openai", {
          apiKeyId,
        });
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
          "openai",
          { combo: combo.name, apiKeyId }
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
type ModelEntry = { id: string; object: string; created: number; owned_by: string };

function listModels(): ModelEntry[] {
  const models: ModelEntry[] = [];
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

  return models;
}

v1.get("/models", (c) => c.json({ object: "list", data: listModels() }));

/**
 * GET /v1/models/:id — part of the OpenAI surface, and some clients probe it
 * before every request to decide whether a model is available.
 *
 * The `{.+}` pattern is required: model ids contain slashes ("oai/gpt-4o", and
 * openrouter's are deeper still), which a plain :id param would truncate.
 */
v1.get("/models/:id{.+}", (c) => {
  const id = decodeURIComponent(c.req.param("id"));
  const found = listModels().find((m) => m.id === id);
  if (found) return c.json(found);

  /**
   * Not in the catalogue is not the same as not routable: a bare id or a
   * registry-id prefix resolves fine even though the listing publishes the
   * canonical alias form. Ask the resolver rather than guessing.
   */
  try {
    const resolved = resolveTargets(id);
    if (resolved.targets.length > 0) {
      return c.json({
        id,
        object: "model",
        created: Math.floor(Date.now() / 1000),
        owned_by: resolved.type === "combo" ? "brouter" : resolved.targets[0].provider,
      });
    }
  } catch {
    // Falls through to the 404 below — that is the answer either way.
  }

  return c.json(
    { error: { message: `Model '${id}' not found`, type: "invalid_request_error", param: "model" } },
    404
  );
});

export default v1;
