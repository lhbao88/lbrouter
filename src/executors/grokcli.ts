import { conversationKey as prefixKey } from "../strategies/affinity.js";
import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";
import { getRegistryEntry } from "../providers/index.js";
import { reasoningReplayFor, hasReasoningItem } from "../translate/reasoningReplay.js";
import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";

/**
 * Grok Build — the `grok` CLI's own backend, cli-chat-proxy.grok.com.
 *
 * It speaks the Responses dialect, but it is a narrower endpoint than OpenAI's:
 * it validates the body and answers a request carrying fields it does not know
 * with an error that names none of them. Three things have to be adjusted, and
 * each of them fails in a way that looks like an account problem rather than a
 * payload one:
 *
 *  - `instructions` must be present, even empty. Absent, the proxy never emits a
 *    single SSE event and the request simply hangs until the timeout.
 *  - the continuation, metadata and retention fields (`metadata`,
 *    `previous_response_id`, `prompt_cache_retention`, `safety_identifier`,
 *    `stream_options`, `stop`) are rejected. brouter is stateless between calls,
 *    so none of them mean anything here anyway.
 *  - a conversation id goes in a header, not the body, and the proxy uses it to
 *    attribute the turn to a session.
 */
export class GrokCliExecutor extends BaseExecutor {
  buildHeaders(
    credentials: ConnectionCredentials,
    stream: boolean,
    body?: any
  ): Record<string, string> {
    const headers = super.buildHeaders(credentials, stream, body);

    /**
     * Only on a request that has a body.
     *
     * `buildHeaders` is also what the model scan borrows to authenticate its GET,
     * and a conversation id on a catalogue listing is meaningless. The id is read
     * back off the body so the header and `prompt_cache_key` agree — the proxy
     * treats a mismatch as two different sessions.
     */
    const conversationId = body?.prompt_cache_key;
    if (typeof conversationId === "string" && conversationId) {
      headers["x-grok-conv-id"] = conversationId;
    }

    // The proxy answers in SSE and nothing else; it also wants to be told that is
    // acceptable. Set here rather than in the registry headers so the model scan,
    // which asks for JSON, is not told to expect a stream.
    headers.Accept = "text/event-stream";

    return headers;
  }

  transformRequest(
    model: string,
    body: any,
    stream: boolean,
    credentials: ConnectionCredentials
  ): any {
    const transformed = super.transformRequest(model, body, stream, credentials);

    // Present or the proxy never starts the stream. An empty string is what the
    // real CLI sends when the caller supplied no system prompt.
    if (typeof transformed.instructions !== "string") transformed.instructions = "";

    for (const field of REJECTED) delete transformed[field];

    /**
     * A conversation id the proxy can group by, stable across the turns of one
     * conversation.
     *
     * This used to be `randomUUID()` per request, on the theory that a stateless
     * router has no server-side turn to continue. That part is true and handled
     * by the facts that the whole conversation is replayed every time and
     * `previous_response_id` is stripped — but the id is *also* what the proxy
     * keys its prompt cache on, and what it groups a session by. A fresh id each
     * turn therefore guaranteed a cache miss on every request: the full prefix
     * was billed as fresh input, and `x-grok-conv-id` named a session that
     * existed for one call. Hashing the stable head of the conversation gives
     * the turns of one conversation the same id without inventing any server
     * state here.
     */
    if (!transformed.prompt_cache_key) transformed.prompt_cache_key = conversationId(transformed);

    replayReasoning(transformed);

    return transformed;
  }

  /**
   * Explain an entitlement error in terms of the thing the user can change.
   *
   * The proxy's own wording ("run out of credits or need a Grok subscription")
   * describes an account with no console credit, which is misleading on a
   * subscription account: what it really means is that *this model* is not covered
   * by the plan, so the request fell through to console billing the account has no
   * credit on. Read literally it sends the user to a billing page to buy something
   * they already have.
   *
   * No id is named on purpose. Which models a plan covers differs per tier and
   * moves, and the proxy's `GET /v1/models` answers with the one id it will
   * definitely serve — so pointing at the scan is advice that stays true, where
   * naming a model is advice that was wrong for the next account along.
   */
  async parseError(response: Response): Promise<string> {
    const message = await super.parseError(response);

    if (ENTITLEMENT.test(message)) {
      return `${message} — on a Grok subscription this usually means the plan does not cover this particular model, rather than a billing problem. Rescan this connection's models and test one from the scanned list.`;
    }

    /**
     * The other half of the same confusion, from the other direction: a console
     * model id (`grok-4`, `grok-code-fast-1`) does not exist on this proxy at all.
     * Matched on the proxy's own wording rather than its `code` field, because the
     * base parser returns `error` and drops `code`.
     */
    if (NOT_FOUND.test(message)) {
      return `${message} — the CLI proxy serves its own model ids, not the console's (there is no grok-4 or grok-code-fast-1 here). Rescan this connection's models.`;
    }

    return message;
  }

  /**
   * The catalogue, plus the ids the catalogue does not admit to.
   *
   * `GET /v1/models` is a real endpoint and worth reading — it carries display
   * names and context windows the curated list cannot — but it under-reports
   * badly: it advertises exactly one model (`grok-4.6`) on an account that also
   * serves `grok-4.5` and `grok-composer-2.5-fast`. Taken literally, a scan would
   * *shrink* a working connection to a single model, since a scan decides
   * membership.
   *
   * So the curated list is folded in behind whatever the proxy admits to. Anything
   * the scan found keeps the provider's own metadata and leads the list; the rest
   * is added with the registry's own on/off flags, and `mergeScannedModels` still
   * lets a user's own choices win over both.
   */
  async fetchModels(
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    modelsUrl: string
  ): Promise<ModelInfo[] | null> {
    const headers = this.buildHeaders(credentials, false);
    delete headers["Content-Type"];
    // buildHeaders asks for a stream, which is right for a chat turn and wrong for
    // a catalogue listing.
    headers.Accept = "application/json";

    const response = await proxyFetch(
      modelsUrl,
      { method: "GET", headers, signal: AbortSignal.timeout(30_000) },
      proxyConfig
    );

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      throw new Error(`Grok model catalogue failed (HTTP ${response.status}): ${detail}`);
    }

    const payload = (await response.json()) as { data?: Array<Record<string, any>> };

    const models: ModelInfo[] = [];
    const seen = new Set<string>();

    for (const entry of payload.data ?? []) {
      const id = entry?.id ?? entry?.model;
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      // The catalogue carries a context window the curated list cannot; keep it
      // so context-aware routing can steer a long request to a larger model.
      const window = Number(entry?.context_window ?? entry?.contextWindow ?? entry?.maxInputTokens);
      models.push({
        id,
        name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id,
        ...(Number.isFinite(window) && window > 0 ? { contextWindow: Math.round(window) } : {}),
      });
    }

    // Nothing at all is a broken catalogue rather than an account with no models;
    // `null` hands it back to the generic scan, whose failure path says so.
    if (models.length === 0) return null;

    for (const model of getRegistryEntry(this.provider)?.models ?? []) {
      if (!seen.has(model.id)) models.push({ ...model });
    }

    return models;
  }
}

/**
 * Put a turn's cached reasoning back in front of its own tool calls.
 *
 * The proxy expects the assistant's `reasoning` items to be replayed alongside
 * the call they produced, and an OpenAI-shaped client cannot carry them — it
 * echoes only the call id and the result. They are therefore cached at the call
 * id when the reply came back (see `reasoningReplay`) and restored here.
 *
 * Placed immediately *before* the first call it belongs to, because the
 * Responses dialect reads `input` in order and a reasoning block is a property
 * of the turn that follows it. Appending at the end would associate it with the
 * wrong turn.
 */
function replayReasoning(body: any): void {
  const input = body?.input;
  if (!Array.isArray(input)) return;

  const callIds: string[] = [];
  for (const item of input) {
    if (item?.type === "function_call" && item.call_id) callIds.push(item.call_id);
  }
  if (callIds.length === 0) return;

  const cached = reasoningReplayFor(callIds);
  if (cached.length === 0) return;

  // A client that carries the reasoning itself must not be given a second copy.
  const missing = cached.filter((item) => !hasReasoningItem(input, item));
  if (missing.length === 0) return;

  const firstCallAt = input.findIndex((item: any) => item?.type === "function_call");
  if (firstCallAt < 0) return;

  input.splice(firstCallAt, 0, ...missing);
}

/**
 * The conversation's id, derived from the part of the request that does not
 * change between its turns: the instructions and the first input item.
 *
 * Deterministic on purpose — see the call site. Truncated and hex-encoded so it
 * is a plain token, and hashed so the instructions (which can hold the user's
 * own text) never travel as a header value.
 */
function conversationId(body: any): string {
  return prefixKey(body, "grokcli")?.slice(0, 32) ?? "grokcli-empty";
}

/**
 * Fields the proxy refuses, all of which describe state it does not keep for us.
 * `store` is left alone: `false` is accepted and is what the CLI sends.
 */
const REJECTED = [
  "metadata",
  "previous_response_id",
  "prompt_cache_retention",
  "safety_identifier",
  "stream_options",
  "stop",
] as const;

/** The proxy's two ways of saying "this account is not entitled to that". */
const ENTITLEMENT = /run out of credits|need a Grok subscription|free-usage-exhausted|included free usage/i;

/** And its way of saying the id does not exist here, whatever the console lists. */
const NOT_FOUND = /not-found|does not exist or your team/i;
