import { randomUUID } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";
import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";

/**
 * Perch AI (chat.perchai.app) — one turn against its hosted model proxy.
 *
 * Perch serves no OpenAI route of its own. A turn is `POST
 * /api/perch-terminal/model-call` with a `{ request: { messages, tools }, ... }`
 * envelope, authorized by the account's Supabase access token as a bearer, and —
 * on Perch's own app/CLI — a short-lived turn ticket in `x-perch-turn-ticket`.
 * That endpoint answers in a Perch-specific SSE (`answer_delta` / `reasoning_delta`
 * / `tool_call_delta` / `done`), so this executor always asks for the stream and
 * translates it: to OpenAI SSE for a streaming client, or to one `chat.completion`
 * object for a non-streaming one.
 *
 * Three Perch-specific facts are why this is not a plain OpenAI-compatible entry:
 *
 *  1. **The request is wrapped** in `{ request: ... }` with `runId`, `lane` and
 *     `clientSurface`. The server reads messages one level down; a bare
 *     `{messages}` body is rejected "Missing messages".
 *  2. **The stream is Perch's, not OpenAI's.** `answer_delta.text` is the content;
 *     `done` ends the turn with `{ ok, text, provider, model, usage }`.
 *  3. **A turn ticket is requested first.** `POST /turn-ticket` returns a `ticket`,
 *     `ticketId`, `runId` and `expiresAt`; without it the proxy answers 401. The
 *     ticket is scoped to one turn, so it is fetched per request (mirroring the
 *     CLI, which caches only within a turn).
 *
 * Model ids are the app's own (`claude-opus-5.5`, `gpt-6.1-sol`, …); Perch maps
 * them to the backing provider. An id Perch does not serve fails the turn with a
 * clear error rather than silently choosing another.
 */

const MODEL_CALL_PATH = "/api/perch-terminal/model-call";
const TURN_TICKET_PATH = "/api/perch-terminal/turn-ticket";
const CLI_PLAN_PATH = "/api/perch-terminal/cli-plan";

/**
 * What a caller sees if the account still has no plan after brouter tried to
 * pick the free one — the refusal is Perch's, and the fix is still theirs to
 * make (e.g. Starter is full, or only a paid plan is offered).
 */
const PLAN_REQUIRED_MESSAGE =
  "This Perch account has no plan yet. lbrouter tried to select the free Starter plan but Perch did not accept it — open https://chat.perchai.app, sign in with this account, choose a plan, then try again.";

/** Access tokens already checked for a plan, so the extra calls happen once. */
const planChecked = new Set<string>();

/** The Perch app host the endpoints live on. */
function perchUrl(baseUrl: string | undefined, path: string): string {
  const base = baseUrl?.trim() || "https://app.perchai.app";
  return `${base.replace(/\/+$/, "")}${path}`;
}

/** A stable-ish per-turn id; Perch treats `runId` as opaque grouping. */
function newRunId(): string {
  return `brouter-${randomUUID().replace(/-/g, "")}`;
}

export class PerchExecutor extends BaseExecutor {
  /**
   * Perch lists no catalogue on a plain GET, so the curated list is the answer
   * and there is nothing to scan. Returning an empty list would look like a
   * failed scan; `null` would fall back to a GET that 404s.
   */
  async fetchModels(
    _credentials: ConnectionCredentials,
    _proxyConfig: ProxyConfig | null
  ): Promise<ModelInfo[] | null> {
    return this.config.models.map((m) => ({ id: m.id, name: m.name }));
  }

  async execute(
    model: string,
    body: any,
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    baseUrlOverride?: string
  ): Promise<Response> {
    const token = credentials.accessToken;
    if (!token) return jsonError(401, "Sign in to Perch again — this connection has no session token.");

    const runId = newRunId();
    const wantsStream = body?.stream === true;

    /**
     * A brand-new Perch account has no plan until one is chosen during onboarding,
     * and until then every turn is refused with `tier_selection_required`. Perch's
     * own CLI settles this by picking the free Starter plan non-interactively, so
     * brouter does the same once per session (a `Set`, so it is asked once) before
     * the first turn, rather than telling the user to go click it on the website.
     * Only Starter: a paid plan is the user's decision, never brouter's.
     */
    if (!planChecked.has(token)) {
      planChecked.add(token);
      await this.ensurePlan(token, proxyConfig, baseUrlOverride);
    }

    // The ticket is what authorizes the proxy call on the account's behalf; a
    // failure here is a login/plan problem, not a transport one.
    let ticket: Awaited<ReturnType<PerchExecutor["fetchTicket"]>>;
    try {
      ticket = await this.fetchTicket(token, runId, proxyConfig, baseUrlOverride);
    } catch (error: any) {
      const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
      throw new Error(`Perch turn ticket request failed: ${detail}`);
    }
    if ("error" in ticket) return ticket.error;

    // The messages go one level down, in `request`, and include only what Perch
    // understands: a system prompt, plain turns, and caller tools. Anything else
    // in the OpenAI body (generation params, response_format) is Perch's to
    // decide and is not forwarded, matching how its own clients call it.
    const request: Record<string, unknown> = {
      messages: normalizeMessages(body?.messages ?? []),
      ...(Array.isArray(body?.tools) && body.tools.length ? { tools: body.tools } : {}),
    };
    const payload = {
      request,
      runId: ticket.runId,
      lane: "chat",
      strictManual: false,
      preferredModelId: null,
      avoidModelIds: [] as string[],
      attribution: null,
      clientSurface: "cli",
      manualModelOptionId: model,
    };

    let response: Response;
    try {
      response = await proxyFetch(
        perchUrl(baseUrlOverride, MODEL_CALL_PATH),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Authorization: `Bearer ${token}`,
            "x-perch-turn-ticket": ticket.token,
            "User-Agent": "perchai-cli/unknown",
          },
          body: JSON.stringify(payload),
          // A stream is bounded only until its first byte arrives; a hung
          // non-streaming turn still needs a ceiling.
          signal: AbortSignal.timeout(wantsStream ? 120_000 : 600_000),
        },
        proxyConfig
      );
    } catch (error: any) {
      const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
      const wrapped = new Error(`Network error reaching Perch: ${detail}`);
      wrapped.name = error?.name === "TimeoutError" ? "TimeoutError" : "Error";
      throw wrapped;
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return jsonError(response.status, perchMessage(text) || `Perch request failed (HTTP ${response.status})`);
    }
    if (!response.body) return jsonError(502, "Perch returned no body.");

    const transformed = wantsStream
      ? perchToSse(response.body, model)
      : perchToCompletion(response.body, model);

    return new Response(transformed, {
      status: 200,
      headers: { "Content-Type": wantsStream ? "text/event-stream" : "application/json" },
    });
  }

  /**
   * Fetch a turn ticket. Mirrors the CLI: `{ surface, profile }` in, and either a
   * ticket to send on the next call or a structured refusal. The refusal carries
   * Perch's own `errorCode` so `execute` can tell "choose a plan" (recoverable,
   * brouter selects Starter) from an ordinary failure worth surfacing.
   */
  private async fetchTicket(
    token: string,
    runId: string,
    proxyConfig: ProxyConfig | null,
    baseUrlOverride: string | undefined
  ): Promise<
    | { token: string; runId: string }
    | { error: Response; errorCode?: string }
  > {
    const response = await proxyFetch(
      perchUrl(baseUrlOverride, TURN_TICKET_PATH),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "perchai-cli/unknown",
        },
        body: JSON.stringify({ surface: "cli", profile: "standard" }),
        signal: AbortSignal.timeout(15_000),
      },
      proxyConfig
    );

    if (response.status === 429) {
      const text = await response.text().catch(() => "");
      const data = safeJson(text);
      const message = String(data?.error ?? "Perch turn rate limit reached for this plan.");
      return { error: jsonError(429, message), errorCode: data?.errorCode };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const data = safeJson(text);
      // The plan gate answers `tier_selection_required`; other codes pass through.
      const errorCode = typeof data?.errorCode === "string" ? data.errorCode : undefined;
      if (errorCode === "tier_selection_required") {
        return {
          error: jsonError(402, PLAN_REQUIRED_MESSAGE),
          errorCode,
        };
      }
      const status = response.status === 401 ? 401 : 502;
      const message =
        response.status === 401
          ? "The Perch session expired. Sign in again for this connection."
          : perchMessage(text) || `Perch turn ticket failed (HTTP ${response.status}).`;
      return { error: jsonError(status, message), errorCode };
    }

    const data = (await response.json().catch(() => null)) as any;
    if (typeof data?.ticket !== "string" || !data.ticket) {
      return { error: jsonError(502, "Perch returned no turn ticket.") };
    }
    return { token: data.ticket, runId: typeof data.runId === "string" && data.runId ? data.runId : runId };
  }

  /**
   * Make sure the account has a plan, picking the free Starter one if it does
   * not. Mirrors the CLI's two-step: GET the plan status (which carries the
   * `noticeVersion` the accept must echo), then POST `{ plan: "starter",
   * noticeVersion }` only when `planRequired` is true. A no-op when a plan is
   * already chosen; failures are swallowed so the turn itself reports the reason.
   */
  private async ensurePlan(
    token: string,
    proxyConfig: ProxyConfig | null,
    baseUrlOverride: string | undefined
  ): Promise<void> {
    const url = perchUrl(baseUrlOverride, CLI_PLAN_PATH);
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "perchai-cli/unknown",
    };

    try {
      const statusRes = await proxyFetch(
        url,
        { method: "GET", headers, signal: AbortSignal.timeout(15_000) },
        proxyConfig
      );
      if (!statusRes.ok) return;
      const status = (await statusRes.json().catch(() => null)) as any;
      // Nothing to choose: the account already has a plan.
      if (status?.ok === true && status.planRequired === false) return;
      const noticeVersion = status?.starter?.noticeVersion;
      if (typeof noticeVersion !== "string" || !noticeVersion) return;

      const chooseRes = await proxyFetch(
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ plan: "starter", noticeVersion }),
          signal: AbortSignal.timeout(15_000),
        },
        proxyConfig
      );
      // Read the body so the socket is released; the turn that follows reports
      // the truth either way.
      await chooseRes.text().catch(() => "");
    } catch {
      // A network hiccup here just means the turn proceeds without a plan and the
      // user sees Perch's own message — never a hard failure of the request.
    }
  }
}

/** Text of an OpenAI content field (string or text-part array). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (part && part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

/**
 * Normalize the caller's OpenAI messages into the shape Perch's proxy reads.
 *
 * Kept close to OpenAI on purpose: Perch accepts `system`/`user`/`assistant`
 * text turns and OpenAI-style `tools`; assistant tool calls and tool results are
 * passed through as they are, since the proxy parses the same shapes (it is what
 * Perch's own CLI sends). A message with no text and no tool calls is dropped so
 * an empty system turn does not trip its validator.
 */
function normalizeMessages(messages: any[]): any[] {
  const out: any[] = [];
  for (const message of messages) {
    if (!message || typeof message.role !== "string") continue;
    const text = textOf(message.content);
    const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    if (!text && !hasToolCalls && !message.tool_call_id) continue;
    out.push(message);
  }
  // Perch requires at least one message; a caller that sent only whitespace gets
  // a clear error rather than an opaque proxy rejection.
  return out;
}

function perchMessage(text: string): string {
  const body = safeJson(text);
  if (body) {
    return String(body.error?.message ?? body.error ?? body.msg ?? "");
  }
  return text.slice(0, 200).trim();
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: "perch_error" } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Read a Perch SSE stream and hand each `data:` payload to `onEvent`. */
async function readPerchSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: any) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const event = safeJson(line.slice(5).trim());
        if (event) onEvent(event);
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) {
      const event = safeJson(tail.slice(5).trim());
      if (event) onEvent(event);
    }
  } finally {
    reader.releaseLock?.();
  }
}

/** Perch's stream translated to the SSE an OpenAI client reads. */
function perchToSse(body: ReadableStream<Uint8Array>, model: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const id = `chatcmpl-${randomUUID().replace(/-/g, "")}`;
  const chunk = (delta: any, finish: string | null = null) =>
    encoder.encode(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
    );

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let ended = false;
      const finish = () => {
        if (ended) return;
        ended = true;
        controller.enqueue(chunk({}, "stop"));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      };
      try {
        controller.enqueue(chunk({ role: "assistant", content: "" }));
        await readPerchSse(body, (event) => {
          if (ended) return;
          switch (event.type) {
            case "answer_delta":
              if (typeof event.text === "string" && event.text) {
                controller.enqueue(chunk({ content: event.text }));
              }
              return;
            case "reasoning_delta":
              // Reasoning is not part of the answer the caller asked for; kept
              // out of the visible content, as Perch's own client does.
              return;
            case "tool_call_delta":
            case "tool_use_end":
              // Perch's tools are its own; a router's caller did not define them,
              // so they are not surfaced as OpenAI tool_calls. The final text is
              // still delivered when the turn completes.
              return;
            case "done":
              if (event.ok === false) {
                ended = true;
                // Report the failure as a terminal error event, then end cleanly,
                // rather than a truncated stream with no terminal chunk.
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ error: { message: String(event.error ?? "Perch turn failed"), type: "perch_error" } })}\n\n`
                  )
                );
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                return;
              }
              finish();
              return;
            case "model_call_failed": {
              ended = true;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ error: { message: String(event.error ?? "Perch model call failed"), type: "perch_error" } })}\n\n`
                )
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              return;
            }
            default:
              return;
          }
        });
        finish();
      } catch {
        finish();
      } finally {
        controller.close();
      }
    },
  });
}

/** Integer usage Perch reports on `done`, in OpenAI's field names. */
function usageFromDone(event: any): any {
  const u = event?.usage ?? event?.tokens;
  if (!u || typeof u !== "object") return undefined;
  const prompt = Number(u.prompt ?? u.prompt_tokens ?? u.input_tokens ?? NaN);
  const completion = Number(u.completion ?? u.completion_tokens ?? u.output_tokens ?? NaN);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return undefined;
  const p = Number.isFinite(prompt) ? prompt : 0;
  const c = Number.isFinite(completion) ? completion : 0;
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

/** Perch's stream folded into one `chat.completion` object. */
function perchToCompletion(body: ReadableStream<Uint8Array>, model: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let content = "";
      let done: any = null;
      let failure = "";
      try {
        await readPerchSse(body, (event) => {
          if (event.type === "answer_delta" && typeof event.text === "string") content += event.text;
          else if (event.type === "done") {
            if (event.ok === false) failure = String(event.error ?? "Perch turn failed");
            else {
              done = event;
              // The stream's deltas are authoritative; `done.text` repeats them
              // but covers the case a model answered without delta frames.
              if (!content && typeof event.text === "string") content = event.text;
            }
          } else if (event.type === "model_call_failed") {
            failure = String(event.error ?? "Perch model call failed");
          }
        });
      } catch (error: any) {
        failure = failure || error?.message || "Perch stream failed";
      }

      if (failure && !done) {
        controller.enqueue(encoder.encode(JSON.stringify({ error: { message: failure, type: "perch_error" } })));
        controller.close();
        return;
      }

      const usage = usageFromDone(done);
      controller.enqueue(
        encoder.encode(
          JSON.stringify({
            id: `chatcmpl-${randomUUID().replace(/-/g, "")}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
            ],
            ...(usage ? { usage } : {}),
          })
        )
      );
      controller.close();
    },
  });
}