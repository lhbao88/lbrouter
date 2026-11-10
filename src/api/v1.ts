import { Hono } from "hono";
import { validateApiKey, getAllConnections, getAllCombos, getComboByName, recordComboResult } from "../store/repos.js";
import type { ApiKeyRejection } from "../store/repos.js";
import { getCatalogEntry, getPublishedCatalog, hasCredit, getUserFreeTokensUsed, getEarnedTokenBalance, spendEarnedTokens, tickTimeBudget, checkComboLimits } from "../store/userRepos.js";
import { resolvedPublicUrl, freeTokenBudget, freeTokenWindowStart, defaultUserRpmLimit } from "../settings.js";
import { getRegistryEntry, PROVIDER_MODELS } from "../providers/index.js";
import { prefixFor } from "../providers/prefix.js";
import { resolveTargets, ModelResolutionError } from "../strategies/resolve.js";
import { mustRedact, redactResponse } from "../strategies/redact.js";
import { clientIp } from "../net/clientIp.js";
import { estimateNewTokens } from "../net/promptDelta.js";
import type { ApiKey } from "../types.js";
import { toClaudeMessage } from "../translate/claude.js";
import { toOpenAI } from "../translate/openai.js";
import { fromResponsesRequest, toResponsesResponse } from "../translate/responses.js";
import { transformOpenAIToClaudeStream, transformOpenAIToResponsesStream } from "../translate/stream.js";

type Vars = { Variables: { apiKey: ApiKey } };

const v1 = new Hono<Vars>();

// Middleware: validate API key
v1.use("*", async (c, next) => {
  // Preflight must not require credentials.
  if (c.req.method === "OPTIONS") return next();

  const authHeader = c.req.header("Authorization") || c.req.header("x-api-key");
  const key = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;

  if (!key) {
    if (c.req.path === "/v1/messages") {
      return jsonError({ type: "error", error: { type: "authentication_error", message: "Missing API key" } }, 401);
    }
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
    if (c.req.path === "/v1/messages") {
      return jsonError({ type: "error", error: { type: "authentication_error", message: "Invalid API key" } }, 401);
    }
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
    // An RPM rejection carries how long to wait, so a well-behaved client backs
    // off instead of retrying into the same closed window.
    if (result.rejection === "rpm_limit" && result.retryAfter) {
      c.header("Retry-After", String(result.retryAfter));
    }
    if (c.req.path === "/v1/messages") {
      return jsonError({ type: "error", error: { type, message } }, status);
    }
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
  user_disabled: { message: "This account has been suspended.", type: "authentication_error", status: 401 },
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
  spend_limit: {
    message: "This API key has reached its spend limit.",
    type: "rate_limit_error",
    status: 429,
  },
  rpm_limit: {
    message: "This API key has exceeded its per-minute request limit. Slow down and retry.",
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
  resolved: {
    type: "direct" | "combo";
    comboName?: string;
    /** `address` is the prefixed form, present only for compatible endpoints. */
    targets: Array<{ provider: string; model: string; address?: string }>;
  }
): string | null {
  const hasScope = apiKey.allowedModels.length > 0 || apiKey.allowedCombos.length > 0;
  if (!hasScope) return null;

  if (resolved.type === "combo") {
    if (apiKey.allowedCombos.includes(resolved.comboName ?? "")) return null;
    return `This API key is not allowed to use combo '${resolved.comboName}'.`;
  }

  /**
   * Direct/bare: allow if any resolved target matches an allowed model.
   *
   * Three spellings are compared, because any of them is what the caller or the
   * picker could have written: the address the request arrived under
   * (`layerx1/lx1-glm-5.3-flash`, which is what the scope picker stores for a
   * compatible endpoint), the registry form (`openai/gpt-4o`), and the bare id
   * an OpenAI SDK sends. Only the registry form was checked at first, so a key
   * scoped to a prefixed endpoint was refused everything it had been granted.
   */
  const allowed = new Set(apiKey.allowedModels);
  for (const target of resolved.targets) {
    const entry = getRegistryEntry(target.provider);
    const registryForm = `${entry?.alias ?? target.provider}/${target.model}`;
    if (
      allowed.has(registryForm) ||
      (target.address && allowed.has(target.address)) ||
      allowed.has(target.model)
    ) {
      return null;
    }
  }
  return "This API key is not allowed to use this model.";
}

/**
 * Route a validated client request. Strategy results stay OpenAI-normalised.
 *
 * Exported for the portal playground, which already holds a validated `ApiKey`
 * record for one of the caller's own keys and needs the same routing, scope and
 * billing path a real `/v1` call takes — rather than a parallel implementation
 * that could drift.
 */
export async function routeRequest(
  body: any,
  apiKey: ApiKey,
  inboundFormat: "openai" | "claude",
  /**
   * Client headers that must reach an Anthropic upstream but have no place in
   * the translated body. Only `anthropic-beta` is forwarded today — it gates
   * body semantics (a one-hour cache TTL), so dropping it silently changed what
   * the caller asked for.
   */
  extraHeaders?: Record<string, string>,
  /**
   * Hand the strategy's body back untouched instead of folding its
   * `streamFailure` in here. `/v1/chat/completions` is already OpenAI-shaped —
   * the strategy appended the error chunk itself — and the adapters for
   * `/v1/messages` and `/v1/responses` do their own folding, because the plain
   * `error` chunk would be lost in a stream they parse rather than forward.
   */
  /**
   * The client IP, recorded on every usage row so the log can show whether
   * several accounts are one machine. Passed in rather than read here because
   * `routeRequest` takes a plain body and has no request context.
   */
  clientIp?: string | null,
  opts: { raw?: boolean } = {}
): Promise<Response> {
  try {
    const modelStr = body.model;

    if (!modelStr || typeof modelStr !== "string") {
      return jsonError(
        { error: { message: "Missing or invalid 'model' parameter", type: "invalid_request_error" } },
        400
      );
    }

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return jsonError(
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
        /**
         * A resolution failure names providers — "Unknown provider 'x'. Known
         * providers: ..." lists the whole registry — which is a map of the
         * gateway a portal key has no business having. Such a key is refused the
         * detail and told only that the model is unavailable.
         */
        if (mustRedact(apiKey)) {
          return jsonError(
            { error: { message: `The model '${modelStr}' is not available.`, type: "invalid_request_error", param: "model" } },
            error.status
          );
        }
        return jsonError(
          { error: { message: error.message, type: "invalid_request_error", param: "model" } },
          error.status
        );
      }
      throw error;
    }

    /**
     * Per-combo request/token ceilings, charged before anything is sent upstream.
     *
     * A published combo is shared: one heavy caller must not saturate the
     * upstream accounts behind it for everyone. The combo's own RPM wins, else
     * the platform default applies. TPM is charged with the request's *new*
     * tokens — the part past the prefix it shares with this key's previous
     * request — because a coding agent re-sends its whole history every turn and
     * the upstream serves that from cache; see `estimateNewTokens`. Refused
     * with a 429 and a Retry-After, the honest status for a rate limit.
     */
    if (resolved.type === "combo" && resolved.comboName) {
      const catalogEntry = getCatalogEntry(resolved.comboName);
      if (catalogEntry) {
        const refusal = checkComboLimits(
          catalogEntry,
          apiKey.id,
          estimateNewTokens(apiKey.id, body),
          defaultUserRpmLimit()
        );
        if (refusal) {
          // The OpenAI-shaped error is what every adapter downstream converts
          // from (`/v1/messages` via `claudeError`), so one shape serves all
          // three surfaces. Retry-After is set at construction — a header added
          // to a Response after the fact does not survive the adapter — so a
          // client backs off instead of retrying into the same closed window.
          return jsonError(
            { error: { message: refusal.message, type: "rate_limit_error" } },
            429,
            { "Retry-After": String(refusal.retryAfter) }
          );
        }
      }
    }

    if (resolved.targets.length === 0) {
      return jsonError(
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
    const violation = scopeViolation(apiKey, resolved);
    if (violation) {
      return jsonError({ error: { message: violation, type: "permission_error" } }, 403);
    }

    /**
     * A portal user's key may only reach the public catalogue.
     *
     * Operator keys (no `userId`) keep the original behaviour — an empty scope
     * means "everything". A portal key is different: an empty `allowedCombos`
     * means "all public models", NOT "all models", so it must never resolve to a
     * bare/direct model or to a combo that is not published. With a non-empty
     * list, `scopeViolation` above already restricted it to those combos; here we
     * additionally require the target to be a published combo, so a user can
     * never address raw provider models or an unpublished/hidden combo.
     */
    if (apiKey.userId) {
      if (resolved.type !== "combo" || !resolved.comboName) {
        return jsonError(
          {
            error: {
              message: "This key can only call shared models. Use the model name from GET /v1/models.",
              type: "permission_error",
            },
          },
          403
        );
      }
      const published = getPublishedCatalog().some((e) => e.comboName === resolved.comboName);
      if (!published) {
        return jsonError(
          {
            error: {
              message: `The model '${resolved.comboName}' is not available.`,
              type: "permission_error",
            },
          },
          403
        );
      }
    }

    /**
     * Credit gate for a portal user's paid combo.
     *
     * Only bites when three things line up: the key belongs to a portal user, the
     * request is for a combo, and that combo is published as `paid`. A free combo,
     * an operator key (no `userId`), or a direct/bare model all pass untouched — so
     * the gate never affects the router's original single-operator use. A user
     * whose wallet has run dry gets a 402 (Payment Required), which is the honest
     * status: the credential is valid, the balance is not.
     */
    if (apiKey.userId && resolved.type === "combo" && resolved.comboName) {
      const catalog = getCatalogEntry(resolved.comboName);
      if (catalog?.access === "paid" && !hasCredit(apiKey.userId)) {
        return jsonError(
          {
            error: {
              message:
                "Your credit has run out. Top up your wallet to keep using paid models: " +
                `${resolvedPublicUrl()}/app#wallet`,
              type: "insufficient_credit",
            },
          },
          402
        );
      }
      /**
       * Free-model budget. When the operator sets a token allowance for free
       * combos, a user who has spent it within the current window (day, month, or
       * all time) is refused — until this, free models were unbounded, so one
       * account could run unlimited traffic through the shared connections. 0 (the
       * default) means no cap. Paid combos are untouched: they are governed by the
       * credit gate above, not this budget.
       */
      const budget = catalog?.access === "free" ? freeTokenBudget() : null;
      if (budget) {
        /**
         * Earned tokens (a gift code, a completed survey) raise this account's
         * allowance by what is still *unspent and unexpired* — not by a lifetime
         * total. So earning 1M and spending 5.5M of a 6M day leaves 0.5M, and
         * tomorrow the allowance is the base plus that 0.5M, not 6M forever.
         * Grants lapse after the operator's configured number of days.
         */
        const earned = getEarnedTokenBalance(apiKey.userId);
        const ceiling = budget.limit + earned;
        if (getUserFreeTokensUsed(apiKey.userId, freeTokenWindowStart(budget.period)) >= ceiling) {
          return jsonError(
            {
              error: {
                message:
                  "You have used your free-model token budget. Paid models are still available if you have credit: " +
                  `${resolvedPublicUrl()}/app#catalog`,
                type: "free_token_limit",
              },
            },
            402
          );
        }
      }
    }

    /**
     * Every usage row is attributed to the key that made the request, so spend
     * can be traced back to the app that caused it.
     */
    const apiKeyId = apiKey?.id ?? null;

    /**
     * A portal key's replies must not name the upstream they came from.
     *
     * `@combo` is what the caller bought; the provider, the real model id and
     * the gateway behind it are the operator's supply chain. Every strategy
     * return below is passed through {@link redactResponse} for such a key so no
     * error body, `provider` field, `attempts` list or upstream `model` id can
     * reveal it. An operator key keeps the full detail — that is its diagnostic
     * value — and the Usage log is never redacted either way.
     */
    const hide = mustRedact(apiKey);
    const publicModel = modelStr;
    const shape = async (response: Response): Promise<Response> =>
      hide ? redactResponse(response, publicModel) : passthrough(response);

    // Direct model — plain fallback across every key of that provider
    if (resolved.type === "direct") {
      const { executeFallback } = await import("../strategies/fallback.js");
      const result = await executeFallback(resolved.targets, body, inboundFormat, { apiKeyId, clientIp, extraHeaders });
      return shape(opts.raw ? result.response : fieldStreamFailure(result));
    }

    const combo = getComboByName(resolved.comboName!);
    if (!combo) {
      return jsonError(
        { error: { message: `Combo not found: ${resolved.comboName}`, type: "invalid_request_error" } },
        404
      );
    }

    /**
     * When the combo, as one unit, started answering. The end-to-end outcome is
     * folded into the combo's own stats once — from the final response status,
     * not the per-upstream calls — so a fallback that failed over to a live
     * member still counts as the one success the caller experienced.
     */
    const comboStarted = Date.now();

    switch (combo.strategy) {
      case "fallback": {
        const { executeFallback } = await import("../strategies/fallback.js");
        const result = await executeFallback(resolved.targets, body, inboundFormat, {
          combo: combo.name,
          apiKeyId,
          clientIp,
          extraHeaders,
          // A combo's members are different models, so a missing one is worth
          // the next member's chance. Stated rather than inferred: the inferred
          // value would be the same today, but this is the reason the rule
          // exists and it should not depend on the members happening to differ.
          scope: "distinct-models",
        });
        return finishCombo(
          combo.name,
          comboStarted,
          opts.raw ? result.response : fieldStreamFailure(result),
          shape
        );
      }

      case "round-robin": {
        const { executeRoundRobin } = await import("../strategies/roundRobin.js");
        const result = await executeRoundRobin(
          combo.name,
          resolved.targets,
          body,
          combo.stickyLimit || 1,
          inboundFormat,
          { apiKeyId, clientIp, extraHeaders }
        );
        return finishCombo(combo.name, comboStarted, result.response, shape);
      }

      case "weighted": {
        const { executeWeighted } = await import("../strategies/weighted.js");
        const result = await executeWeighted(combo.name, resolved.targets, body, inboundFormat, {
          apiKeyId,
          clientIp,
          extraHeaders,
        });
        return finishCombo(combo.name, comboStarted, result.response, shape);
      }

      case "cheapest": {
        const { executeCheapest } = await import("../strategies/cheapest.js");
        const result = await executeCheapest(combo.name, resolved.targets, body, inboundFormat, {
          apiKeyId,
          clientIp,
          extraHeaders,
          // The members are different models, so a member that can no longer
          // answer (a retired id, a too-long prompt) is worth the next-cheapest
          // member's chance rather than failing the whole request.
          scope: "distinct-models",
        });
        return finishCombo(combo.name, comboStarted, result.response, shape);
      }

      case "fusion": {
        if (!resolved.judgeTarget) {
          return jsonError(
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
          return jsonError(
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
          inboundFormat,
          { combo: combo.name, apiKeyId, clientIp }
        );
        return finishCombo(combo.name, comboStarted, result.response, shape);
      }

      default:
        return jsonError(
          { error: { message: `Unknown strategy: ${combo.strategy}`, type: "server_error" } },
          500
        );
    }
  } catch (error: any) {
    console.error("[v1/chat/completions]", error);
    /**
     * A thrown error can name an internal host, a credential or a provider — the
     * "All targets failed:" roll-up is built from raw upstream text. For a portal
     * key that must not reach the caller, so the message is collapsed to a
     * neutral server error; an operator key keeps it for diagnosis.
     */
    if (mustRedact(apiKey)) {
      return jsonError({ error: { message: "Internal server error", type: "server_error" } }, 500);
    }
    return jsonError(
      { error: { message: error.message || "Internal server error", type: "server_error" } },
      500
    );
  }
}

/**
 * Fold a strategy's `streamFailure` into the body it belongs to.
 *
 * The strategy already appended the failure as an OpenAI `error` chunk to the
 * stream it returned (see `executeFallback`), which is what an OpenAI-shaped
 * caller — and the two adapters below — expect to find. `executeFallback`
 * cannot append it itself because the response is fielded before the body is
 * read, so the strategy hands the error over and the body is re-framed here to
 * carry it, once, at the end.
 */
function fieldStreamFailure<
  T extends { response: Response; streamFailure?: { message: string; status: number } }
>(result: T): Response {
  const failure = result.streamFailure;
  if (
    !failure ||
    !result.response.body ||
    !(result.response.headers.get("content-type") ?? "").includes("text/event-stream")
  ) {
    return result.response;
  }
  const source = result.response.body.getReader();
  const preluded = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ error: { message: failure.message, type: "upstream_error", code: failure.status } })}\n\n`
        )
      );
    },
    async pull(controller) {
      const { done, value } = await source.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      source.cancel(reason).catch(() => {});
    },
  });
  return new Response(preluded, { status: result.response.status, headers: result.response.headers });
}

/**
 * The same failure rendered for each streaming surface that re-translates the
 * OpenAI stream for its own client. Built lazily per request, after the call:
 * `executeFallback` fills its `streamFailure` box only once the body is read,
 * which is after these strings are made — so they are read then, not now.
 */
function streamFailureFrom(routed: any): { claude: string; responses: string } | undefined {
  if (!routed?.streamFailure) return undefined;
  const { message, status } = routed.streamFailure as { message: string; status: number };
  return {
    claude: `event: error\ndata: ${JSON.stringify({
      type: "error",
      error: { type: "api_error", message },
    })}\n\n`,
    responses: `event: error\ndata: ${JSON.stringify({
      type: "error",
      code: "server_error",
      message,
      sequence_number: 0,
    })}\n\n`,
  };
}

function jsonError(body: any, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

async function readJson(c: any): Promise<{ body?: any; error?: Response }> {
  try {
    const body = await c.req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { error: jsonError({ error: { message: "Request body must be a JSON object", type: "invalid_request_error" } }, 400) };
    }
    return { body };
  } catch {
    return { error: jsonError({ error: { message: "Request body must be valid JSON", type: "invalid_request_error" } }, 400) };
  }
}

// POST /v1/chat/completions
v1.post("/chat/completions", async (c) => {
  const parsed = await readJson(c);
  return parsed.error ?? routeRequest(parsed.body, c.get("apiKey"), "openai", undefined, clientIp(c), { raw: true });
});

/** POST /v1/responses — OpenAI Responses API compatible surface. */
v1.post("/responses", async (c) => {
  const parsed = await readJson(c);
  if (parsed.error) return parsed.error;
  const body = parsed.body;
  if (!body.model || typeof body.model !== "string") {
    return jsonError({ error: { message: "Missing or invalid 'model' parameter", type: "invalid_request_error", param: "model" } }, 400);
  }
  if (typeof body.input !== "string" && (!Array.isArray(body.input) || body.input.length === 0)) {
    return jsonError({ error: { message: "'input' must be a non-empty string or array", type: "invalid_request_error", param: "input" } }, 400);
  }

  // Strategies intentionally operate on the canonical Chat Completions shape;
  // translate the public Responses request at the edge, then translate the
  // normalised result back to Responses before returning it to the caller.
  const canonical = fromResponsesRequest(body);
  /**
   * The reasoning items stay on the body as it crosses the edge.
   *
   * They came in as Responses items and go back out as Responses items on the
   * way to the upstream; the chat-completions shape in the middle is this
   * router's internal one, so `reasoning_item` rides along there as an
   * unknown-to-OpenAI field that every other layer treats as opaque. Without
   * this the edge dropped them, and a Codex conversation lost the state the
   * backend continues from — and the cached prefix changed every turn.
   */
  const request = toOpenAI(canonical, undefined, { carryReasoning: true });
  /**
   * How each tool was declared, which the reply has to be shaped by: a freeform
   * tool answers with a raw string, a namespaced one with its namespace restored.
   * The canonical request is the only place that survives both translations, and
   * it is dropped here rather than carried into the strategies.
   */
  const identities = canonical.toolIdentities;
  const routed = await routeRequest(request, c.get("apiKey"), "openai", undefined, clientIp(c));
  if (!routed.ok) return routed;

  if (!body.stream) {
    const completion = await routed.json();
    return new Response(JSON.stringify(toResponsesResponse(completion, identities)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  /**
   * The strategy's mid-stream failure, read through this adapter as one more
   * OpenAI `error` chunk — `transformOpenAIToResponsesStream` turns that into a
   * Responses `error` event, so the client is told to retry instead of taking a
   * truncated turn as complete.
   */
  const failure = streamFailureFrom(routed);
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const event of transformOpenAIToResponsesStream(routed, body.model, identities)) {
          controller.enqueue(new TextEncoder().encode(event));
        }
        if (failure) controller.enqueue(new TextEncoder().encode(failure.responses));
        controller.close();
      } catch (error) {
        if (failure) {
          // The transformer itself threw — the same death the strategy already
          // saw, reported here only when it did not get to append its own.
          controller.enqueue(new TextEncoder().encode(failure.responses));
          controller.close();
          return;
        }
        controller.error(error);
      }
    },
    cancel() { routed.body?.cancel().catch(() => {}); },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});

/** Anthropic-compatible error object, including the top-level `type`. */
async function claudeError(response: Response): Promise<Response> {
  if (response.ok) return response;
  let message = "Request failed";
  let type = "api_error";
  try {
    const payload = await response.json() as any;
    message = payload?.error?.message ?? payload?.message ?? message;
    type = response.status === 401 ? "authentication_error" : response.status === 429 ? "rate_limit_error" : response.status < 500 ? "invalid_request_error" : "api_error";
  } catch { /* retain the safe generic message */ }
  return jsonError({ type: "error", error: { type, message } }, response.status);
}

/** POST /v1/messages — Anthropic Messages API compatible surface. */
v1.post("/messages", async (c) => {
  const parsed = await readJson(c);
  if (parsed.error) return claudeError(parsed.error);
  const body = parsed.body;
  if (!body.model || typeof body.model !== "string") {
    return jsonError({ type: "error", error: { type: "invalid_request_error", message: "Missing or invalid 'model' parameter" } }, 400);
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return jsonError({ type: "error", error: { type: "invalid_request_error", message: "'messages' must be a non-empty array" } }, 400);
  }
  /**
   * The client's beta flags are headers, and the translator drops the body's
   * `anthropic_beta` on purpose (an OpenAI upstream rejects unknown fields).
   * Forwarding the header is the only way a beta — a one-hour cache TTL, say —
   * reaches an Anthropic upstream as the caller requested it.
   */
  const beta = c.req.header("anthropic-beta");
  const routed = await routeRequest(
    body,
    c.get("apiKey"),
    "claude",
    beta ? { "anthropic-beta": beta } : undefined,
    clientIp(c)
  );
  if (!routed.ok) return claudeError(routed);

  if (!body.stream) {
    const openai = await routed.json();
    return new Response(JSON.stringify(toClaudeMessage(openai, body.model)), {
      status: routed.status,
      headers: { "Content-Type": "application/json", "anthropic-version": c.req.header("anthropic-version") || "2023-06-01" },
    });
  }

  /**
   * The strategy's mid-stream failure, read through this adapter as one more
   * OpenAI `error` chunk — `transformOpenAIToClaudeStream` turns that into an
   * Anthropic `error` event (the last event of a stream, by the protocol), so an
   * agent retries or stops loudly rather than treating a truncated turn as done.
   */
  const failure = streamFailureFrom(routed);
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of transformOpenAIToClaudeStream(routed, body.model)) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        if (failure) controller.enqueue(new TextEncoder().encode(failure.claude));
        controller.close();
      } catch (error) {
        if (failure) {
          controller.enqueue(new TextEncoder().encode(failure.claude));
          controller.close();
          return;
        }
        controller.error(error);
      }
    },
    cancel() { routed.body?.cancel().catch(() => {}); },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "anthropic-version": c.req.header("anthropic-version") || "2023-06-01",
    },
  });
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

/**
 * Fold the combo's end-to-end outcome into its rolling stats, then forward the
 * response untouched. A 2xx is the success the caller saw; anything else — a
 * combo that exhausted every member, a 4xx from bad input — is the failure the
 * combo delivered as one unit. Best effort: a stats write must never change the
 * bytes the client receives, so the recording is fire-and-forget.
 */
async function finishCombo(
  comboName: string,
  startedAt: number,
  response: Response,
  /** How to render the body for the caller — `passthrough`, or redacted for a portal key. */
  render: (response: Response) => Promise<Response> = async (r) => passthrough(r)
): Promise<Response> {
  try {
    recordComboResult(comboName, {
      ok: response.status >= 200 && response.status < 300,
      latencyMs: Date.now() - startedAt,
    });
  } catch (error) {
    console.error("[recordComboResult]", error);
  }
  // Accrue the combo's active-serving budget. Ticking *after* the response
  // means this in-flight request is always served; once the budget is spent the
  // storefront entry is auto-hidden, and the next request is rejected by the
  // published-catalogue gate before routing. Best effort, like the stats write:
  // a budget bookkeeping failure must never change the bytes the caller gets.
  try {
    tickTimeBudget(comboName);
  } catch (error) {
    console.error("[tickTimeBudget]", error);
  }
  return render(response);
}

type ModelEntry = { id: string; object: string; created: number; owned_by: string };

/**
 * GET /v1/models — the model ids this key can actually call.
 *
 * The listing is **scoped to the calling key**, not to the gateway. A key
 * granted one combo used to be handed every model on the box — every provider
 * endpoint and every other combo — and every client that populates a picker
 * from `/v1/models` offered its user reachable-looking choices that all answered
 * 403. A catalogue is a promise; listing what the credential cannot use is worse
 * than listing nothing.
 *
 * The rules mirror `scopeViolation` exactly, so what is advertised and what is
 * accepted cannot drift:
 *
 * - No scope at all (both lists empty) means the key may call anything, so the
 *   listing stays complete.
 * - A scoped key sees the combos it was granted, plus the direct models it was
 *   granted. A direct model is published in the same three spellings the scope
 *   check accepts, so a client that lists ids and sends one back is never
 *   refused the id it was just shown.
 * - Scope on models alone hides every combo and vice versa, matching the gate: a
 *   key scoped to combos is not allowed a bare model at all.
 *
 * The one asymmetry is a granted model that is not currently present on any
 * enabled connection. The gate would accept it if it resolved, so it is listed:
 * dropping it would make a temporarily unconfigured model look revoked, which is
 * a different and more alarming claim than "not ready right now".
 */
function listModels(apiKey?: ApiKey): ModelEntry[] {
  const models: ModelEntry[] = [];
  const seen = new Set<string>();
  const created = Math.floor(Date.now() / 1000);

  const add = (id: string, ownedBy: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    models.push({ id, object: "model", created, owned_by: ownedBy });
  };

  /**
   * Operator keys (admin panel, internal callers) hold no scope and keep the
   * full catalogue. A user key is always scoped to combos — `POST /portal/keys`
   * grants nothing else — so it never reaches the direct-model branch below.
   */
  const allowedCombos = new Set(apiKey?.allowedCombos ?? []);
  const allowedModels = new Set(apiKey?.allowedModels ?? []);
  /**
   * A portal key is treated as combos-only for listing purposes, whatever raw
   * model grants it happens to hold. `routeRequest` already refuses such a key a
   * bare model, and the listing must not advertise an address the gate would 403
   * — nor name the provider that serves one.
   */
  const portal = mustRedact(apiKey);
  const scoped = portal || allowedCombos.size > 0 || allowedModels.size > 0;
  /**
   * Whether bare models are in play at all. An unscoped key may call anything,
   * so it lists everything; a key scoped to models lists those; a key scoped to
   * combos alone (or any portal key) is refused bare models by the gate and so
   * is not shown any.
   */
  const listsDirect = !portal && (!scoped || allowedModels.size > 0);

  for (const conn of getAllConnections()) {
    if (!conn.enabled || !listsDirect) continue;
    const entry = getRegistryEntry(conn.provider);
    if (!entry) continue;

    // Models discovered/entered on the connection win; the registry list is the
    // fallback for connections that have never been scanned.
    const list = conn.models.length > 0 ? conn.models : PROVIDER_MODELS[entry.alias] || [];
    /**
     * Addressed under the connection's own prefix where it has one, so two
     * compatible endpoints serving the same model id list as two distinct ids
     * instead of one id twice. See `src/providers/prefix.ts`.
     */
    const prefix = prefixFor(conn);
    for (const model of list) {
      const address = `${prefix}/${model.id}`;
      const registryForm = `${entry.alias}/${model.id}`;
      if (
        !scoped ||
        allowedModels.has(address) ||
        allowedModels.has(registryForm) ||
        allowedModels.has(model.id)
      ) {
        add(address, conn.endpointName || entry.display.name);
      }
    }
  }

  /**
   * A portal key with no explicit combo grants may call any *published* combo
   * (see the route gate in `routeRequest`), so its listing is the published
   * catalogue. One with grants sees exactly those. Never a bare model, and
   * never the strategy name — that is a supply-chain hint.
   */
  const visibleCombos = portal
    ? allowedCombos.size > 0
      ? [...allowedCombos]
      : getPublishedCatalog().map((e) => e.comboName)
    : getAllCombos().map((c) => ({ name: c.name, strategy: c.strategy }));

  for (const combo of visibleCombos) {
    const name = typeof combo === "string" ? combo : (combo as { name: string }).name;
    if (!portal && scoped && !allowedCombos.has(name)) continue;
    /**
     * Listed in the bare spelling, because that is the form the resolver accepts
     * and the form a client sends back: `resolveBare` looks the name up as a
     * combo before treating it as a bare model id, so listing `@name` would
     * advertise an id no client needed to send. The `@name` spelling still
     * routes (older configs, and the dashboard's copy-id button, send it), it is
     * just no longer what the catalogue advertises.
     */
    add(name, portal ? "brouter" : `brouter:${(combo as { strategy?: string }).strategy}`);
  }

  /**
   * Direct models the key was granted but that no enabled connection currently
   * serves: see the asymmetry noted above. The bare id is listed because that is
   * the spelling a client sends and the gate accepts.
   */
  if (listsDirect && scoped) {
    for (const granted of allowedModels) {
      if (models.some((m) => m.id === granted)) continue;
      const bare = granted.includes("/") ? granted.slice(granted.lastIndexOf("/") + 1) : granted;
      if (models.some((m) => m.id === bare)) continue;
      add(granted, "brouter");
    }
  }

  return models;
}

v1.get("/models", (c) => c.json({ object: "list", data: listModels(c.get("apiKey")) }));

/**
 * GET /v1/models/:id — part of the OpenAI surface, and some clients probe it
 * before every request to decide whether a model is available.
 *
 * The `{.+}` pattern is required: model ids contain slashes ("oai/gpt-4o", and
 * openrouter's are deeper still), which a plain :id param would truncate.
 *
 * Scoped to the calling key like the listing, so a client that consults this
 * before sending is told the truth about what its own next request will do. An
 * id the key may not use reads as a 404, the same answer as one that does not
 * exist: telling a caller "that exists but is not yours" is a map of the gateway
 * it has no business having.
 */
v1.get("/models/:id{.+}", (c) => {
  const apiKey = c.get("apiKey");
  const id = decodeURIComponent(c.req.param("id"));
  const found = listModels(apiKey).find((m) => m.id === id);
  if (found) return c.json(found);

  /**
   * Not in the catalogue is not the same as not routable: a bare id or a
   * registry-id prefix resolves fine even though the listing publishes the
   * canonical alias form. Ask the resolver rather than guessing.
   */
  try {
    const resolved = resolveTargets(id);
    // Resolution alone is not permission — a scoped key must be within its scope
    // to see this id, exactly as it must be to call it.
    if (resolved.targets.length > 0 && !scopeViolation(apiKey, resolved)) {
      return c.json({
        id,
        object: "model",
        created: Math.floor(Date.now() / 1000),
        // `owned_by` would otherwise name the upstream provider. A portal key
        // only ever sees the combos it was granted, so nothing is lost by
        // refusing to reveal who serves a bare id it probed for.
        owned_by: resolved.type === "combo" || mustRedact(apiKey) ? "brouter" : resolved.targets[0].provider,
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
