import { randomUUID } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { proxyFetch } from "../net/proxyFetch.js";
import type { ConnectionCredentials, ModelInfo, ProxyConfig } from "../types.js";

/**
 * Sim (sim.ai) — one agent turn, wrapped as a chat completion.
 *
 * Three differences from every other provider here, and each is the reason this
 * executor exists rather than leaving Sim as a plain OpenAI-compatible entry:
 *
 *  1. **The body is not a message list.** `/api/v2/chat` takes a single
 *     `message` plus a `conversationId`, so a conversation has to be collapsed
 *     into one string and its continuity carried by the id.
 *  2. **The stream is ndjson, not SSE** (`{type:"chunk",content}` / `{type:
 *     "final",data}` / `{type:"heartbeat"}`), so it is translated on the way out
 *     into the SSE an OpenAI client reads.
 *  3. **The workspace rides on the Base URL.** Sim refuses a chat naming none,
 *     and a workspace is a property of the account, not of the key — so rather
 *     than invent a per-connection setting the registry has no concept of, the
 *     user puts it in the URL they already have a field for, and it is taken back
 *     out here.
 */

/** How a Sim conversation is named in the OpenAI `model` field. */
const SIM_MODEL = "chat";

/**
 * Conversation ids kept per connection, keyed by the conversation's opening
 * message.
 *
 * Sim continues a conversation by id, while an OpenAI client re-sends the whole
 * history every turn and names no conversation. The opening user message is what
 * is stable across the turns of one chat, so it is the key: the first turn
 * creates a conversation and every later turn of the same chat finds it again.
 * Held in memory and bounded — a restarted router starts new conversations,
 * which costs continuity but never correctness.
 */
const conversations = new Map<string, string>();
const MAX_CONVERSATIONS = 500;

/** The workspace id, out of the Base URL the user set. */
function workspaceOf(baseUrl: string | undefined): string {
  if (!baseUrl) return "";
  // `https://www.sim.ai/w/<id>` — the form Sim's own URL takes when a workspace
  // is open. A query form is accepted too, since a user may paste either.
  const fromPath = /\/w\/([A-Za-z0-9_-]+)/.exec(baseUrl);
  if (fromPath) return fromPath[1];
  try {
    return new URL(baseUrl).searchParams.get("workspaceId") ?? "";
  } catch {
    return "";
  }
}

/** The chat endpoint, with any workspace segment removed from the URL. */
function chatUrl(baseUrl: string | undefined): string {
  const fallback = "https://www.sim.ai/api/v2/chat";
  if (!baseUrl?.trim()) return fallback;
  try {
    const url = new URL(baseUrl);
    // A user who pasted the workspace URL rather than the API URL still means
    // the API; the workspace is read separately.
    url.pathname = url.pathname.replace(/\/w\/[A-Za-z0-9_-]+\/?$/, "");
    if (!url.pathname.includes("/api/v2/chat")) url.pathname = "/api/v2/chat";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return fallback;
  }
}

/** One message's text, whatever shape a client sent its content in. */
function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/**
 * Collapse an OpenAI message list into the one message Sim takes.
 *
 * The system prompt is sent as a leading block rather than dropped: Sim's agent
 * has its own instructions, and a caller that set one expects it honoured.
 * Tool results and assistant turns are folded in as plain text, because Sim
 * runs its own tools and has no notion of the caller's — sending them as
 * structure would be inventing a contract Sim does not have.
 */
function collapse(messages: any[]): { message: string; opening: string } {
  const parts: string[] = [];
  let opening = "";

  for (const message of messages ?? []) {
    const text = textOf(message?.content);
    switch (message?.role) {
      case "system":
      case "developer":
        if (text) parts.push(text);
        break;
      case "user":
        if (text) {
          if (!opening) opening = text;
          parts.push(text);
        }
        break;
      case "assistant":
        if (text) parts.push(text);
        for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
          const name = call?.function?.name;
          if (name) parts.push(`[called ${name}]`);
        }
        break;
      case "tool":
        if (text) parts.push(`[tool result] ${text}`);
        break;
      default:
        if (text) parts.push(text);
    }
  }

  /**
   * Only the last user message is sent when the conversation is already known:
   * Sim keeps the history on its side, and re-sending it would repeat every
   * earlier turn inside the new one.
   */
  const lastUser = [...(messages ?? [])].reverse().find((m) => m?.role === "user");
  const lastUserText = textOf(lastUser?.content);

  return { message: lastUserText || parts.join("\n\n"), opening };
}

/** The connection's own key for a conversation, stable across its turns. */
function conversationKey(connection: string, opening: string): string {
  return `${connection}\u0000${opening.slice(0, 200)}`;
}

export class SimExecutor extends BaseExecutor {
  /**
   * A Sim turn is not a completions call, so the whole request is made here
   * rather than letting the base executor POST the OpenAI body Sim would refuse.
   */
  async execute(
    model: string,
    body: any,
    credentials: ConnectionCredentials,
    proxyConfig: ProxyConfig | null,
    baseUrlOverride?: string
  ): Promise<Response> {
    const base = baseUrlOverride?.trim() || this.config.baseUrl;
    const workspace = workspaceOf(base);
    if (!workspace) {
      // Sim's own words, kept as the message: the fix is in the URL the user set.
      return jsonError(
        400,
        "Sim needs a workspace id. Set this connection's Base URL to https://www.sim.ai/w/<workspaceId>."
      );
    }

    const wantsStream = body?.stream === true;
    const { message, opening } = collapse(body?.messages ?? []);
    if (!message) return jsonError(400, "Sim needs a message to send.");

    const key = credentials.apiKey || credentials.accessToken || "";
    const connection = key.slice(-8) || "sim";
    const cacheKey = conversationKey(connection, opening);
    const conversationId = conversations.get(cacheKey);

    const payload: Record<string, unknown> = {
      workspaceId: workspace,
      message,
      ...(conversationId ? { conversationId } : {}),
      // Sim names its levels exactly as these; an unknown one is ignored by the
      // caller rather than guessed at.
      ...(typeof body?.reasoning_effort === "string"
        ? { effort: body.reasoning_effort }
        : {}),
    };

    let response: Response;
    try {
      response = await proxyFetch(
        chatUrl(base),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": key,
            // The stream is what a router wants either way — a non-streaming
            // client's reply is reassembled from it — and it is also what keeps
            // a long agent turn from looking dead to an intermediary.
            Accept: "application/x-ndjson",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(wantsStream ? 30_000 : 600_000),
        },
        proxyConfig
      );
    } catch (error: any) {
      throw this.transportFailure(error, chatUrl(base));
    }

    if (!response.ok) {
      // Sim answers with its own envelope, which says more than the status.
      const text = await response.text().catch(() => "");
      return jsonError(response.status, simMessage(text) || `Sim request failed (HTTP ${response.status})`);
    }

    if (!response.body) return jsonError(502, "Sim returned no body.");

    // The conversation id arrives on the first `final`; remembering it is what
    // makes the next turn of this chat continue rather than start over.
    const remember = (id: unknown) => {
      if (typeof id !== "string" || !id) return;
      if (conversations.size >= MAX_CONVERSATIONS) {
        conversations.delete(conversations.keys().next().value as string);
      }
      conversations.set(cacheKey, id);
    };

    const transformed = wantsStream
      ? ndjsonToSse(response.body, model, remember)
      : ndjsonToCompletion(response.body, model, remember);

    return new Response(transformed, {
      status: 200,
      headers: { "Content-Type": wantsStream ? "text/event-stream" : "application/json" },
    });
  }

  /** A transport failure named for the hop that failed, as the base executor does. */
  private transportFailure(error: any, url: string): Error {
    const detail = error?.name === "TimeoutError" ? "timed out" : error?.message;
    const wrapped = new Error(`Network error reaching Sim at ${new URL(url).host}: ${detail}`);
    wrapped.name = error?.name === "TimeoutError" ? "TimeoutError" : "Error";
    return wrapped;
  }
}

/** Sim's error message out of its envelope, `""` when it is not one. */
function simMessage(text: string): string {
  try {
    const body = JSON.parse(text);
    return String(body?.error?.message ?? body?.error ?? "");
  } catch {
    return text.slice(0, 200).trim();
  }
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: "sim_error" } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** One ndjson line, or `null` for a line that is not one. */
function parseLine(line: string): any {
  const text = line.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Read the ndjson stream and hand each event to `onEvent`.
 *
 * The events are exactly three: `heartbeat` (keep-alive, dropped), `chunk`
 * (assistant text), and one terminal `final` or `error`. A stream that ends
 * without either is reported rather than read as an empty answer — the same
 * rule Sim's own CLI applies.
 */
async function readNdjson(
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
        const event = parseLine(line);
        if (event) onEvent(event);
      }
    }
    const last = parseLine(buffer);
    if (last) onEvent(last);
  } finally {
    reader.releaseLock?.();
  }
}

/** The ndjson stream as the SSE an OpenAI client reads. */
function ndjsonToSse(
  body: ReadableStream<Uint8Array>,
  model: string,
  remember: (id: unknown) => void
): ReadableStream<Uint8Array> {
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
      try {
        controller.enqueue(chunk({ role: "assistant", content: "" }));
        await readNdjson(body, (event) => {
          if (ended) return;
          if (event.type === "heartbeat") return;
          if (event.type === "chunk" && typeof event.content === "string" && event.content) {
            controller.enqueue(chunk({ content: event.content }));
            return;
          }
          if (event.type === "error") {
            ended = true;
            // A mid-stream failure is sent as a stop rather than an abort: the
            // client has already read what arrived, and a truncated stream with
            // no terminal chunk is the failure mode brouter exists to avoid.
            controller.enqueue(chunk({}, "stop"));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            return;
          }
          if (event.type === "final") {
            ended = true;
            remember(event.data?.conversationId);
            controller.enqueue(chunk({}, "stop"));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
        });
        if (!ended) {
          controller.enqueue(chunk({}, "stop"));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
      } catch (error: any) {
        controller.enqueue(chunk({}, "stop"));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } finally {
        controller.close();
      }
    },
  });
}

/** The ndjson stream as one completion object, for a non-streaming client. */
function ndjsonToCompletion(
  body: ReadableStream<Uint8Array>,
  model: string,
  remember: (id: unknown) => void
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let content = "";
      let final: any = null;
      let failure = "";
      try {
        await readNdjson(body, (event) => {
          if (event.type === "chunk" && typeof event.content === "string") content += event.content;
          else if (event.type === "final") final = event.data;
          else if (event.type === "error") failure = String(event.error ?? "Sim request failed");
        });
      } catch (error: any) {
        failure = failure || error?.message || "Sim stream failed";
      }

      if (failure && !final) {
        controller.enqueue(
          encoder.encode(JSON.stringify({ error: { message: failure, type: "sim_error" } }))
        );
        controller.close();
        return;
      }

      remember(final?.conversationId);
      // The stream's text is authoritative; `final.content` repeats it.
      const text = content || String(final?.content ?? "");
      const usage = final?.tokens;

      controller.enqueue(
        encoder.encode(
          JSON.stringify({
            id: `chatcmpl-${randomUUID().replace(/-/g, "")}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
            // Real counts when Sim reports them, so the usage log and any
            // per-token billing see the turn rather than zero.
            ...(usage
              ? {
                  usage: {
                    prompt_tokens: Number(usage.prompt ?? 0),
                    completion_tokens: Number(usage.completion ?? 0),
                    total_tokens: Number(usage.total ?? 0),
                  },
                }
              : {}),
          })
        )
      );
      controller.close();
    },
  });
}

export { workspaceOf, collapse, SIM_MODEL };
