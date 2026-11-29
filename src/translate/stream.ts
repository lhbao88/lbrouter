/**
 * Stream transformation utilities for SSE (Server-Sent Events)
 */

import type { ToolIdentity } from "../types.js";
import { identityFor, unwrapCustomToolInput } from "./responsesTools.js";
import { readUsage } from "./openai.js";
import { mapFinishReason } from "./gemini.js";
import { claudeCacheUsage, SAFEGUARD_RESULTS_FIELD } from "./claude.js";
import { rememberThoughtSignature } from "./thoughtSignatures.js";
import { rememberReasoningReplay, reasoningItemsOf } from "./reasoningReplay.js";

/**
 * Parse an SSE byte stream into events.
 *
 * Follows the event-stream framing rules that matter in practice:
 * CRLF as well as LF line endings, `data:` repeated across lines being joined
 * with a newline, and a final event that EOF cuts off before its blank line.
 * Getting any of these wrong silently drops content mid-response.
 */
export async function* parseSSE(
  response: Response
): AsyncGenerator<{ event: string; data: string }> {
  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  // Collected per event: the spec joins repeated data: fields with "\n".
  let dataLines: string[] = [];

  const takeEvent = (): { event: string; data: string } | null => {
    if (dataLines.length === 0) return null;
    const payload = { event, data: dataLines.join("\n") };
    event = "";
    dataLines = [];
    return payload;
  };

  const handleLine = (raw: string): { event: string; data: string } | null => {
    // Strip the CR of a CRLF pair; a bare "\r" would otherwise end up inside
    // the JSON payload and break the parse.
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;

    if (line === "") return takeEvent();
    // A leading colon marks a comment — heartbeats use this.
    if (line.startsWith(":")) return null;

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    // Exactly one optional space after the colon is part of the framing; any
    // further spaces belong to the value.
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
    return null;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const ready = handleLine(line);
        if (ready) yield ready;
      }
    }

    // Flush whatever EOF interrupted: a trailing line, then any pending event.
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const ready = handleLine(buffer);
      if (ready) yield ready;
    }
    const last = takeEvent();
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Token counts a streamed response reported as it ended.
 *
 * Streaming usage only shows up in the final chunks, so it cannot be returned;
 * a transformer reports it through this callback instead. Without it every
 * streamed request logs zero tokens, which is most traffic from a chat client.
 */
export interface StreamUsage {
  promptTokens: number;
  completionTokens: number;
  /**
   * Prompt-cache accounting, when the upstream reported it. Optional because a
   * transformer that never sees a cache count leaves them out entirely rather
   * than logging a misleading zero; the sink treats absent as unknown.
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** The portion of `cacheWriteTokens` written into a one-hour cache. */
  cacheWrite1hTokens?: number;
}
export type UsageSink = (usage: StreamUsage) => void;

/** Map OpenAI's finish-reason vocabulary to the Messages API vocabulary. */
function claudeStopReason(reason: string | null | undefined): string | null {
  if (reason === "length") return "max_tokens";
  if (reason === "tool_calls") return "tool_use";
  if (reason === "stop" || reason === "content_filter") return "end_turn";
  return reason ?? "end_turn";
}

/**
 * Work out which tool call an incoming delta belongs to, when the upstream may
 * have omitted `tool_calls[].index`.
 *
 * OpenAI streams a call as one leading delta carrying `id` and `function.name`,
 * followed by deltas carrying only argument fragments, and `index` is what ties
 * them together. Plenty of OpenAI-compatible backends — TheHive among them —
 * **omit `index` entirely**. The old fallback of `call.index ?? map.size` then
 * re-keyed every *fragment* as a fresh call, because the map grows each time one
 * is added: a single `Read` streamed over three deltas became three separate
 * tool calls (`call-1`, `toolu_1`, `toolu_2`).
 *
 * A client executes all three. The first reads the file; the rest are refused —
 * "Wasted call — file unchanged since your last Read. Refer to that earlier
 * tool_result instead." — and an agent whose tool calls keep coming back
 * rejected retries them, which is what a model looping on one Read actually is
 * from the outside.
 *
 * With no `index` to go on, the `id` is the discriminator: a delta that names
 * one starts a call, and a delta that does not is a continuation of the last one
 * opened. That is exactly how the OpenAI schema defines the two shapes.
 *
 * Returns a per-stream function — one instance per response, since the ids it
 * remembers must not outlive the turn that used them.
 */
function toolKeyTracker(): (call: any, size: number) => number {
  let lastKey = -1;
  const byId = new Map<string, number>();
  return (call: any, size: number): number => {
    if (typeof call?.index === "number") return call.index;
    if (call?.id) {
      const seen = byId.get(call.id);
      if (seen !== undefined) return seen;
      byId.set(call.id, size);
      lastKey = size;
      return size;
    }
    // A fragment with neither index nor id continues the call just opened.
    return lastKey < 0 ? 0 : lastKey;
  };
}

/**
 * Mint a tool-call id that cannot collide with one already in the conversation.
 *
 * Upstreams number tool calls *positionally within a turn* — TheHive emits
 * `call-0-0`, `call-0-1`, then starts again at `call-0-0` on the next turn —
 * and some, like DeepSeek's own API, use a bare `call-0`. Handed to a client
 * unchanged, that makes the same id name two different calls in one
 * conversation: turn 1's `Read` and turn 2's `Grep` are both `call-0`.
 *
 * A client pairs a `tool_result` with its call by that id, so a reused id
 * attaches the earlier result to the wrong call. The model then sees a call it
 * believes was never answered and issues it again — which the client refuses as
 * a duplicate ("Wasted call — file unchanged since your last Read"), so the
 * model tries again, and the turn never resolves. That loop is what an agent
 * shows as a tool use that keeps repeating and finally interrupts.
 *
 * The fix is to own the ids on the way out. Anthropic ids are opaque to the
 * client — it echoes back whatever brouter sent — and upstreams accept a
 * self-minted id on replay (verified against TheHive), so a namespaced id is
 * both safe and sufficient. The original is kept as a readable suffix so a log
 * line still connects to what the provider called it.
 */
let toolIdSeq = 0;

function toolIdMinter(): (upstreamId: string | undefined, index: number) => string {
  // Within one stream a repeated upstream id keeps the id already minted for
  // it: the argument fragments of one call arrive as separate deltas, and they
  // must not each be given a new identity.
  const minted = new Map<number, string>();
  return (upstreamId: string | undefined, index: number): string => {
    const existing = minted.get(index);
    if (existing) return existing;
    // Counter, not a timestamp: two streams can start in the same millisecond,
    // and the whole point is that no two calls ever share an id.
    const suffix = upstreamId ? `-${upstreamId.replace(/[^A-Za-z0-9_-]/g, "")}` : "";
    const id = `toolu_br${(toolIdSeq++).toString(36)}${suffix}`;
    minted.set(index, id);
    return id;
  };
}

/**
 * Transform OpenAI chat-completion SSE into Anthropic Messages SSE.
 *
 * brouter normalises every upstream stream to OpenAI chunks in the strategy
 * layer.  This final adapter makes `/v1/messages` genuinely Anthropic
 * compatible, including text and tool-use content block lifecycle events.
 */
export async function* transformOpenAIToClaudeStream(
  response: Response,
  model: string,
  onUsage?: UsageSink
): AsyncGenerator<string> {
  const emit = (event: string, payload: any) =>
    `event: ${event}\ndata: ${JSON.stringify({ type: event, ...payload })}\n\n`;
  let id = `msg_${Date.now()}`;
  let responseModel = model;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  /** The reason the content ended; recorded when the upstream sends it. */
  let stopReason: string | null = null;
  /**
   * The provider's Auto mode verdict, if this stream carried one.
   *
   * `transformClaudeStream` puts it on a chunk's top level (see its
   * `verdictChunk`), so it is picked up here on the way through rather than at
   * the end: Anthropic sends it on the `message_delta` that also carries the
   * stop reason, and the closing frame below is assembled from scratch.
   */
  let safeguardResults: unknown;
  let textStarted = false;
  let textStopped = false;
  let nextBlock = 0;
  let textBlock = 0;
  const tools = new Map<number, { block: number; started: boolean }>();

  // Which tool call an incoming delta belongs to; see `toolKeyTracker`.
  const toolKeyFor = toolKeyTracker();
  // Ids handed to the client are brouter's, so a provider that reuses one
  // across turns cannot make two calls share an identity; see `toolIdMinter`.
  const mintToolId = toolIdMinter();

  const start = () =>
    emit("message_start", {
      message: {
        id,
        type: "message",
        role: "assistant",
        model: responseModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    });
  let opened = false;
  const open = () => {
    if (opened) return "";
    opened = true;
    return start();
  };
  const openText = () => {
    let events = open();
    if (!textStarted) {
      textStarted = true;
      textBlock = nextBlock++;
      events += emit("content_block_start", { index: textBlock, content_block: { type: "text", text: "" } });
    }
    return events;
  };

  /**
   * The events that close whatever is still open, emitted exactly once.
   *
   * Two paths reach the end of the loop rather than the `finish_reason` return
   * above — the upstream closed cleanly without one, and the upstream *threw*
   * mid-turn — and both owe the client the same closing frame. Getting this
   * wrong on the second path is what an agent renders as an interrupted tool
   * use: the stream simply stops with a `content_block_start` still open.
   *
   * `stopReason` is what the turn should report. Absent, it is inferred from
   * whether a tool call was in flight, which is what the turn was doing when
   * the stream ended.
   */
  let closed = false;
  const close = function* (stopReason?: string | null): Generator<string> {
    if (closed) return;
    closed = true;
    yield openText();
    if (!textStopped) yield emit("content_block_stop", { index: textBlock });
    for (const tool of tools.values()) yield emit("content_block_stop", { index: tool.block });
    /**
     * The full usage rides on `message_delta`.
     *
     * `message_start` goes out before the upstream has said anything, so it
     * could only ever carry zero input tokens — and the cache halves, which an
     * Anthropic client displays as "cached", were dropped here entirely. The
     * Anthropic SDK merges `usage` from `message_delta` over what it kept from
     * `message_start`, so this is the one event that can still report them.
     * `input_tokens` is the fresh share: `readUsage` has already taken the
     * cached prefix out, matching Anthropic's own convention.
     */
    yield emit("message_delta", {
      delta: {
        stop_reason: stopReason ?? (tools.size ? "tool_use" : "end_turn"),
        stop_sequence: null,
        // Passed through whole: the shape is the provider's, and a Claude
        // Desktop session that does not find it here switches Auto mode to its
        // own local check and stops the turn. Absent is the normal case for
        // every other caller.
        ...(safeguardResults !== undefined ? { [SAFEGUARD_RESULTS_FIELD]: safeguardResults } : {}),
      },
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        ...(cacheReadTokens || cacheWriteTokens
          ? {
              cache_read_input_tokens: cacheReadTokens,
              cache_creation_input_tokens: cacheWriteTokens,
            }
          : {}),
      },
    });
    yield emit("message_stop", {});
    onUsage?.({ promptTokens: inputTokens, completionTokens: outputTokens, cacheReadTokens, cacheWriteTokens });
  };

  try {
    for await (const { data } of parseSSE(response)) {
      if (data === "[DONE]") break;
      let payload: any;
      try {
        payload = JSON.parse(data);
      } catch {
        continue;
      }
      if (payload.id) id = payload.id.replace(/^chatcmpl/, "msg");
      if (payload.model) responseModel = payload.model;
      // The verdict arrives on a chunk of its own, with no content; it is
      // re-emitted on the closing `message_delta` below.
      if (payload[SAFEGUARD_RESULTS_FIELD] !== undefined) {
        safeguardResults = payload[SAFEGUARD_RESULTS_FIELD];
      }
      if (payload.usage) {
        const counted = readUsage(payload.usage);
        if (counted.promptTokens) inputTokens = counted.promptTokens;
        if (counted.completionTokens) outputTokens = counted.completionTokens;
        if (counted.cacheReadTokens) cacheReadTokens = counted.cacheReadTokens;
        if (counted.cacheWriteTokens) cacheWriteTokens = counted.cacheWriteTokens;
      }

      const choice = payload.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      if (typeof delta.content === "string" && delta.content) {
        yield openText();
        yield emit("content_block_delta", { index: textBlock, delta: { type: "text_delta", text: delta.content } });
      }
      for (const call of delta.tool_calls ?? []) {
        const key = toolKeyFor(call, tools.size);
        let tool = tools.get(key);
        if (!tool) {
          tool = { block: nextBlock++, started: false };
          tools.set(key, tool);
        }
        if (!tool.started) {
          yield open();
          tool.started = true;
          yield emit("content_block_start", {
            index: tool.block,
            content_block: {
              type: "tool_use",
              id: mintToolId(call.id, key),
              name: call.function?.name ?? "",
              input: {},
            },
          });
        }
        if (typeof call.function?.arguments === "string" && call.function.arguments) {
          yield emit("content_block_delta", {
            index: tool.block,
            delta: { type: "input_json_delta", partial_json: call.function.arguments },
          });
        }
      }
      /**
       * The finish reason ends the *content*, but not the read.
       *
       * OpenAI sends `finish_reason` on the last content chunk and the usage
       * chunk (with an empty `choices` array) after it. Returning here skipped
       * that chunk, so `input_tokens` stayed 0 and every cache count was lost on
       * the `/v1/messages` surface. The terminal events are therefore deferred
       * until the stream actually ends; if the upstream dies in between, the
       * catch below still emits them, so a client is never left without an
       * ending.
       */
      if (choice.finish_reason) {
        stopReason = claudeStopReason(choice.finish_reason);
        continue;
      }
    }

    yield* close(stopReason);
  } catch (error) {
    /**
     * A read failure *after* the finish reason is not an interrupted turn.
     *
     * The upstream already declared how the turn ended, so the client is owed
     * an ending and the answer is otherwise complete; what died was the
     * trailing usage chunk or the socket itself. The closing frames go out with
     * the reason that was recorded, and the error is swallowed: rethrowing
     * would hand the strategy layer a "failed stream" for a turn that was
     * delivered, logging it against the connection's health and telling the
     * client to retry an answer it already received.
     */
    if (stopReason !== null) {
      for (const event of close(stopReason)) yield event;
      return;
    }

    /**
     * The upstream died mid-turn and the read threw.
     *
     * Everything already sent stays sent, so the client has a half-finished
     * tool call — and no terminal event to end it. Closing the frame before
     * rethrowing is what turns "an interrupted tool use" into a turn that
     * ended: the client sees the block closed with `tool_use`, resolves its
     * state machine, and the caller's own error handling still runs.
     *
     * The events are drained here rather than in the caller because only this
     * scope knows what was open. They survive the error because a chunk
     * enqueued before `controller.error()` is still delivered.
     */
    for (const event of close()) yield event;
    throw error;
  }
}

/**
 * Transform Claude stream to OpenAI format
 */
export async function* transformClaudeStream(
  response: Response,
  onUsage?: UsageSink
): AsyncGenerator<string> {
  // One completion is one id: the OpenAI contract has every chunk of a response
  // share it, and clients group deltas by id. A fresh Date.now() per chunk made
  // each delta look like a separate completion.
  const id = `chatcmpl-${Date.now()}`;
  const chunk = (delta: any, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "claude",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  /**
   * A Claude Desktop Auto mode verdict, forwarded out-of-band.
   *
   * It belongs to the Anthropic protocol, not to a chat completion, so it
   * cannot ride in `delta` (an OpenAI client would try to read it as text) —
   * it goes on the chunk's own top level, where the `/v1/messages` adapter
   * finds it again and no other reader looks. See the `message_delta` branch.
   */
  const verdictChunk = (verdict: unknown) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "claude",
      choices: [{ index: 0, delta: {}, finish_reason: null }],
      [SAFEGUARD_RESULTS_FIELD]: verdict,
    })}\n\n`;

  // Claude reports input tokens on message_start and output tokens on
  // message_delta, so both halves have to be stitched together.
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let cacheWrite1hTokens = 0;
  /** Anthropic content-block index → OpenAI tool_calls array index. */
  const toolIndexes = new Map<number, number>();
  let nextToolIndex = 0;
  /** The finish reason already sent, if any — the ending is not repeated. */
  let finishReason: string | null = null;
  /** Whether the upstream closed the stream itself. */
  let sawStop = false;

  /**
   * The `{role:"assistant"}` opener, for the same reason as in the Gemini
   * transformer: a client learns from it that this is the assistant's turn, and
   * an agent runtime will not attach a tool call to a turn it was never told
   * started. This endpoint serves Claude models too, so both paths need it.
   */
  let opened = false;
  const open = (): string | null => {
    if (opened) return null;
    opened = true;
    return chunk({ role: "assistant", content: "" }, null);
  };

  for await (const { event, data } of parseSSE(response)) {
    if (data === "[DONE]") {
      // Already framed; the epilogue below only fills a missing ending in.
      sawStop = true;
      yield "data: [DONE]\n\n";
      break;
    }

    let claudeChunk: any;
    try {
      claudeChunk = JSON.parse(data);
    } catch (error) {
      console.error("[transformClaudeStream] Parse error:", error);
      continue;
    }

    if (event === "message_start") {
      const usage = claudeChunk.message?.usage;
      if (usage) {
        // Anthropic reports cache tokens apart from input_tokens, on
        // message_start, split by TTL — see `claudeCacheUsage`.
        const counted = claudeCacheUsage(usage, promptTokens, completionTokens, cacheWriteTokens);
        promptTokens = counted.promptTokens;
        completionTokens = counted.completionTokens;
        cacheReadTokens = counted.cacheReadTokens;
        cacheWriteTokens = counted.cacheWriteTokens;
        cacheWrite1hTokens = counted.cacheWrite1hTokens ?? 0;
      }
      continue;
    }

    if (event === "content_block_delta") {
      const delta = claudeChunk.delta;
      if (delta?.type === "text_delta") {
        const first = open();
        if (first) yield first;
        yield chunk({ content: delta.text }, null);
      }
      if (delta?.type === "input_json_delta") {
        const index = toolIndexes.get(claudeChunk.index);
        if (index !== undefined) {
          yield chunk({ tool_calls: [{ index, function: { arguments: delta.partial_json ?? "" } }] }, null);
        }
      }
      continue;
    }

    /**
     * A Messages tool call begins with its id/name in content_block_start; only
     * the JSON argument fragments arrive later.  Dropping this event produced
     * an impossible response for Claude Code: stop_reason=tool_use with no
     * tool_use block after the final OpenAI→Anthropic translation.
     */
    if (event === "content_block_start" && claudeChunk.content_block?.type === "tool_use") {
      const index = nextToolIndex++;
      toolIndexes.set(claudeChunk.index, index);
      const first = open();
      if (first) yield first;
      yield chunk(
        {
          tool_calls: [
            {
              index,
              id: claudeChunk.content_block.id,
              type: "function",
              function: { name: claudeChunk.content_block.name ?? "", arguments: "" },
            },
          ],
        },
        null
      );
      continue;
    }

    if (event === "message_delta") {
      if (claudeChunk.usage?.output_tokens !== undefined) {
        completionTokens = claudeChunk.usage.output_tokens;
      }
      /**
       * Claude Desktop's provider-side Auto mode verdict rides *here*, on the
       * delta, and is not part of the completion at all.
       *
       * Dropped, the session reads the turn as "the gateway lost my verdict":
       * it switches Auto mode to its local check and stops the turn at the
       * first action that needed a review. Forwarded on a chunk of its own so
       * the OpenAI-normalised stream carries it — the `chat` object is what the
       * Anthropic adapter at `/v1/messages` reads it back out of. The field is
       * opaque and its contents change between Claude Desktop versions, so it
       * is copied whole rather than parsed.
       */
      const verdict = claudeChunk.delta?.[SAFEGUARD_RESULTS_FIELD];
      if (verdict !== undefined) yield verdictChunk(verdict);
      const stopReason = claudeChunk.delta?.stop_reason;
      if (stopReason) {
        finishReason = stopReason === "end_turn" ? "stop" : stopReason === "tool_use" ? "tool_calls" : stopReason;
        yield chunk({}, finishReason);
      }
      continue;
    }

    if (event === "message_stop") {
      yield "data: [DONE]\n\n";
      sawStop = true;
      break;
    }
  }

  /**
   * A Claude endpoint that simply stops — a dropped connection, or a body that
   * ends without `message_stop` — used to leave the OpenAI client with a stream
   * that never closed, since `[DONE]` was only emitted on that event. The
   * finish reason is still derived here as the Anthropic adapter does, so the
   * client can at least settle the turn; a tool-calling turn resolves as
   * `tool_calls`, which is what its calls need to be treated as complete.
   */
  if (!sawStop) {
    if (!finishReason) yield chunk({}, toolIndexes.size > 0 ? "tool_calls" : "stop");
    yield "data: [DONE]\n\n";
  } else if (!finishReason) {
    yield chunk({}, toolIndexes.size > 0 ? "tool_calls" : "stop");
  }

  onUsage?.({ promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens, cacheWrite1hTokens });
}

/**
 * Transform a Gemini stream to OpenAI chunks.
 *
 * Reads the SSE framing that `?alt=sse` produces (see BaseExecutor.buildUrl).
 * A payload that is bare JSON rather than an SSE event is still accepted, so a
 * proxy or gateway that strips the framing does not break the response.
 */
export async function* transformGeminiStream(
  response: Response,
  onUsage?: UsageSink
): AsyncGenerator<string> {
  const id = `chatcmpl-${Date.now()}`;
  const chunk = (delta: any, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "gemini",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;

  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let toolIndex = 0;
  let sawToolCall = false;
  /** The last raw Gemini finish reason seen, mapped to OpenAI's set at the end. */
  let geminiFinish: string | undefined;

  /**
   * The `{role:"assistant"}` opener every OpenAI stream begins with.
   *
   * It is not decoration: it is how a client learns that what follows is the
   * assistant's turn rather than a continuation of its own message, and agent
   * runtimes key their whole state machine off it. Omitting it is silent — the
   * stream still parses and the text still arrives — so a plain chat client
   * looks fine while an agent does not.
   *
   * VS Code's Copilot agent is the one that exposed this. Given a tool call with
   * no opener it does not attach the call to an assistant turn, so it never runs
   * the tool and never moves on: it re-issues the same call until the turn times
   * out, which is the "ran five minutes and produced nothing" report. Every
   * other transformer here already opens its stream this way; this one did not.
   */
  let opened = false;
  const open = (): string | null => {
    if (opened) return null;
    opened = true;
    return chunk({ role: "assistant", content: "" }, null);
  };

  for await (const { data } of parseSSE(response)) {
    if (data === "[DONE]") break;

    let payload: any;
    try {
      payload = JSON.parse(data);
    } catch (error) {
      console.error("[transformGeminiStream] Parse error:", error);
      continue;
    }

    // Gemini repeats cumulative counts on every chunk; the last one wins.
    const meta = payload.usageMetadata;
    if (meta) {
      // `promptTokenCount` includes the cached prefix; the usage row wants the
      // fresh share, so the cached count is taken out here rather than billed
      // at the full input rate. A chunk that omits either count leaves the
      // previous one alone — the counts are cumulative, not deltas.
      if (meta.cachedContentTokenCount !== undefined) {
        cacheReadTokens = meta.cachedContentTokenCount;
      }
      if (meta.promptTokenCount !== undefined) {
        promptTokens = Math.max(0, meta.promptTokenCount - (meta.cachedContentTokenCount ?? 0));
      }
      if (meta.candidatesTokenCount !== undefined) {
        completionTokens = meta.candidatesTokenCount;
      }
    }

    const candidate = payload.candidates?.[0];
    if (!candidate) continue;

    for (const part of candidate.content?.parts ?? []) {
      /**
       * A tool call, which the old loop dropped on the floor — it forwarded only
       * `part.text`. Gemini streams the model's decision to call a tool as a
       * `functionCall` part, so an agentic request (a VS Code agent, say) came
       * back as a 200 with no content and no tool call at all: the client showed
       * "thinking…" and then nothing. Emit it as one OpenAI tool_call delta with
       * the full arguments; streaming clients accumulate these by `index`.
       */
      if (part.functionCall) {
        sawToolCall = true;
        const id = `call_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
        // Kept so this call can be replayed on the next turn; Gemini 3.x rejects
        // a replayed functionCall that has lost its signature. See thoughtSignatures.
        rememberThoughtSignature(id, part.functionCall.name, part.thoughtSignature);
        const first = open();
        if (first) yield first;
        yield chunk(
          {
            tool_calls: [
              {
                index: toolIndex++,
                id,
                type: "function",
                function: {
                  name: part.functionCall.name,
                  arguments: JSON.stringify(part.functionCall.args ?? {}),
                },
                /**
                 * Handed to the client in the conventional place as well, so a
                 * caller that understands it can carry the signature itself
                 * rather than depending on this router's cache.
                 */
                ...(part.thoughtSignature
                  ? { extra_content: { google: { thought_signature: part.thoughtSignature } } }
                  : {}),
              },
            ],
          },
          null
        );
        continue;
      }

      /**
       * A thinking model's reasoning. Gemini marks it `thought: true`; kept out
       * of `content` so it does not read as the answer itself, and surfaced as
       * `reasoning_content` for the clients that show it. Folding it into content
       * (the old behaviour for any `part.text`) put the model's scratchpad in the
       * reply.
       */
      if (part.thought && part.text) {
        const first = open();
        if (first) yield first;
        yield chunk({ reasoning_content: part.text }, null);
        continue;
      }

      if (part.text) {
        const first = open();
        if (first) yield first;
        yield chunk({ content: part.text }, null);
      }
    }

    // Gemini reports the reason on its final chunk. Keep the last one seen and
    // emit a single, OpenAI-mapped finish_reason after the loop, rather than
    // forwarding the raw value mid-stream: `.toLowerCase()` produced "safety"
    // and "max_tokens", neither of which an OpenAI client recognises.
    if (candidate.finishReason) geminiFinish = candidate.finishReason;
  }

  /**
   * Every OpenAI stream ends with one chunk carrying a finish_reason, then
   * `[DONE]`. Gemini's own reason is mapped into OpenAI's vocabulary — STOP→stop,
   * MAX_TOKENS→length, SAFETY→content_filter — and a tool-calling turn always
   * ends as `tool_calls`.
   *
   * This was missing entirely for a normal (STOP) reply: the stream emitted its
   * text and went straight to `[DONE]` with no terminating finish_reason. Claude
   * Code re-derived one in its own Anthropic adapter, so `/v1/messages` looked
   * fine — but a raw OpenAI client reading this passthrough (a VS Code agent) saw
   * a turn that never cleanly finished. It read the answer as truncated, and on a
   * tool turn whose *follow-up* reply also lacked a stop, it treated the task as
   * unfinished and re-issued the call instead of moving on — the "answers cut
   * off" and "loops on the same tool" reports.
   */
  yield chunk({}, mapFinishReason(geminiFinish, sawToolCall));

  yield "data: [DONE]\n\n";
  onUsage?.({ promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens: 0 });
}

/**
 * Transform an OpenAI Responses stream into OpenAI chat chunks.
 *
 * The Responses API streams *typed* events — `response.output_text.delta`,
 * `response.function_call_arguments.delta`, `response.completed` and a dozen
 * more — none of which an OpenAI client can read. Forwarding them verbatim (the
 * old behaviour, since this format fell through to passOpenAIStream) produced a
 * stream that parsed as SSE and contained no content whatsoever.
 */
export async function* transformResponsesStream(
  response: Response,
  onUsage?: UsageSink
): AsyncGenerator<string> {
  const id = `chatcmpl-${Date.now()}`;
  let model = "openai-responses";
  const chunk = (delta: any, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;

  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  /** Whether a `{role:"assistant"}` opener has been sent; clients expect one. */
  let opened = false;
  /**
   * output_index → tool_calls index.
   *
   * Responses numbers *all* output items in one sequence — reasoning, messages
   * and calls alike — while OpenAI's tool_calls array is indexed from 0 across
   * calls only. Passing the raw index through leaves gaps that make a client
   * either drop the call or hold a slot open forever.
   */
  const toolIndex = new Map<number, number>();
  let nextToolIndex = 0;
  let sawToolCall = false;
  let finishReason: string | null = null;
  /** The call ids this turn issued, so its reasoning can be cached against them. */
  const callIds: string[] = [];

  const open = (): string | null => {
    if (opened) return null;
    opened = true;
    return chunk({ role: "assistant", content: "" }, null);
  };

  for await (const { data } of parseSSE(response)) {
    if (data === "[DONE]") break;

    let event: any;
    try {
      event = JSON.parse(data);
    } catch (error) {
      console.error("[transformResponsesStream] Parse error:", error);
      continue;
    }

    // The event name is in the payload as well as the SSE `event:` field, and
    // some gateways strip the framing — prefer the payload so both work.
    const type = event?.type ?? "";
    if (event?.response?.model) model = event.response.model;

    if (type === "response.output_text.delta" && event.delta) {
      const first = open();
      if (first) yield first;
      yield chunk({ content: event.delta }, null);
      continue;
    }

    // Reasoning models emit their summary as its own delta stream.
    if (
      (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") &&
      event.delta
    ) {
      const first = open();
      if (first) yield first;
      yield chunk({ reasoning_content: event.delta }, null);
      continue;
    }

    if (type === "response.refusal.delta" && event.delta) {
      const first = open();
      if (first) yield first;
      yield chunk({ refusal: event.delta }, null);
      continue;
    }

    /**
     * A call's name and id arrive once, on the item itself; only the arguments
     * are streamed. A client that never receives the name cannot dispatch the
     * call no matter how complete the arguments are.
     */
    /**
     * A declared call opens the same way whichever shape it has.
     *
     * The Responses dialect has two item types for a tool call: `function_call`
     * for a JSON-argument one, and `custom_tool_call` for a freeform one whose
     * input is a raw string. Grok and Codex use the custom form for their own
     * tools, so matching only `function_call` dropped every such call on the
     * floor: the client was never told a call existed, and — with nothing else
     * to act on — an agent would retry the same tool until its turn ran out.
     */
    if (
      type === "response.output_item.added" &&
      (event.item?.type === "function_call" || event.item?.type === "custom_tool_call")
    ) {
      const index = nextToolIndex++;
      toolIndex.set(event.output_index ?? index, index);
      sawToolCall = true;
      // `call_id` is what a later function_call_output quotes, and what this
      // turn's reasoning is cached against; `id` identifies the item only.
      const callId = event.item.call_id || event.item.id;
      if (callId) callIds.push(callId);
      const first = open();
      if (first) yield first;
      yield chunk(
        {
          tool_calls: [
            {
              index,
              id: event.item.call_id || event.item.id,
              type: "function",
              function: { name: event.item.name ?? "", arguments: "" },
            },
          ],
        },
        null
      );
      continue;
    }

    /**
     * The payload of a custom call streams under its own event name.
     *
     * `custom_tool_call_input.delta` carries exactly what
     * `function_call_arguments.delta` carries for a JSON call — the caller sees
     * both as `arguments` — so the only thing that differed was the name.
     */
    if (
      (type === "response.function_call_arguments.delta" ||
        type === "response.custom_tool_call_input.delta") &&
      event.delta
    ) {
      // An unannounced item still needs a stable slot rather than being dropped.
      let index = toolIndex.get(event.output_index ?? -1);
      if (index === undefined) {
        index = nextToolIndex++;
        toolIndex.set(event.output_index ?? index, index);
        sawToolCall = true;
      }
      yield chunk(
        { tool_calls: [{ index, function: { arguments: event.delta } }] },
        null
      );
      continue;
    }

    if (type === "response.completed" || type === "response.incomplete") {
      const payload = event.response ?? {};

      /**
       * Keep the turn's reasoning blocks for the next turn.
       *
       * xAI's backend expects a replayed tool exchange to carry the `reasoning`
       * items the model produced alongside the call, and an OpenAI-shaped client
       * cannot hold them. Cached here, at the point the raw items are still
       * visible, against every call this turn made. Harmless for the providers
       * that do not need it — nothing reads these entries unless an executor
       * asks, and only `grokcli` does.
       */
      if (sawToolCall) {
        rememberReasoningReplay(callIds, reasoningItemsOf(payload.output));
      }

      if (payload.usage) {
        const counted = readUsage(payload.usage);
        // A completed event that reports nothing must not wipe what an earlier
        // event already reported, so each half only moves when it is present.
        if (counted.promptTokens || counted.completionTokens) {
          promptTokens = counted.promptTokens;
          completionTokens = counted.completionTokens;
        }
        if (counted.cacheReadTokens) cacheReadTokens = counted.cacheReadTokens;
      }
      const reason = payload.incomplete_details?.reason;
      finishReason =
        reason === "max_output_tokens"
          ? "length"
          : reason === "content_filter"
            ? "content_filter"
            : sawToolCall
              ? "tool_calls"
              : "stop";
      break;
    }

    /**
     * A failed or cancelled response ends the stream too. Without this the
     * generator runs to EOF and the client is left with a silent truncation
     * instead of a finish reason.
     */
    if (type === "response.failed" || type === "error" || type === "response.cancelled") {
      const message =
        event.response?.error?.message || event.message || event.error?.message || "stream failed";
      /**
       * Reported as a failure, not appended to the answer.
       *
       * Writing it into `content` and closing with `finish_reason: "stop"` made
       * an upstream failure indistinguishable from a short but complete answer —
       * the very symptom of a reply that stops mid-sentence with no explanation.
       * A client cannot retry, log, or even notice a problem it was told was a
       * normal ending.
       *
       * The error travels on its own `error` field, which OpenAI clients surface
       * as a stream error, and the finish reason says what actually happened.
       */
      const first = open();
      if (first) yield first;
      /**
       * The finish reason stays a standard value, and the error rides beside it.
       *
       * `finish_reason` is an enum every client switches on, and an unrecognised
       * member is not uniformly handled — some drop the chunk, some treat it as
       * an unknown stop. `error` is the field OpenAI's own SDKs check, and it is
       * what the assembler below reads, so the failure is unambiguous without
       * asking a client to understand a reason it has never seen.
       */
      yield `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        error: { message, type: "upstream_error" },
      })}\n\n`;
      finishReason = "stop";
      break;
    }
  }

  const first = open();
  if (first) yield first;
  yield chunk({}, finishReason ?? (sawToolCall ? "tool_calls" : "stop"));
  yield "data: [DONE]\n\n";
  onUsage?.({ promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens: 0 });
}

/**
 * Resolve a call's declaration against the request that announced it.
 *
 * Separate from the call site because the answer is needed twice: once for the
 * opening event, and again if the function name only arrived in a later delta —
 * a gateway that sends the name after the id would otherwise open the call with
 * no identity, and every event describing it would be shaped as a plain
 * `function_call`.
 */
function applyIdentity(
  tool: { name: string; custom: boolean; localName: string; namespace?: string },
  identities: ToolIdentity[] | undefined
): void {
  const identity = identityFor(tool.name, identities ?? []);
  tool.custom = identity?.custom === true;
  tool.localName = identity?.localName ?? tool.name;
  tool.namespace = identity?.namespace;
}

/**
 * Transform brouter's OpenAI-normalised chat SSE into Responses API events.
 *
 * `identities` says how each tool was declared, and it changes the shape of the
 * events for one of them: a freeform tool has to come back as a
 * `custom_tool_call` whose payload is its own `custom_tool_call_input.*` event
 * stream with a raw string, not as a `function_call` carrying JSON arguments.
 * Codex dispatches on that distinction — a patch delivered as JSON arguments is
 * refused by the grammar the tool was declared with.
 */
export async function* transformOpenAIToResponsesStream(
  response: Response,
  requestedModel: string,
  identities?: ToolIdentity[]
): AsyncGenerator<string> {
  const id = `resp_${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  let model = requestedModel;
  let openedMessage = false;
  let text = "";
  let promptTokens = 0;
  let completionTokens = 0;
  const tools = new Map<
    number,
    {
      id: string;
      name: string;
      arguments: string;
      custom: boolean;
      localName: string;
      namespace?: string;
      /** The `output_index` the call was announced with, so its close matches. */
      index: number;
    }
  >();
  // An upstream that omits `index` would otherwise split one call per fragment.
  const toolKeyFor = toolKeyTracker();
  // Brouter's own tool-call ids; see `toolIdMinter`.
  const mintToolId = toolIdMinter();
  const emit = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const base = (status: string, output: any[] = []) => ({
    id, object: "response", created_at: created, status, error: null,
    incomplete_details: null, model, output, parallel_tool_calls: true,
  });
  const openMessage = () => {
    if (openedMessage) return "";
    openedMessage = true;
    const item = { id: `msg_${id}`, type: "message", status: "in_progress", role: "assistant", content: [] as any[] };
    return emit("response.output_item.added", { response_id: id, output_index: 0, item }) +
      emit("response.content_part.added", { response_id: id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] }, item_id: item.id });
  };

  yield emit("response.created", { response: base("in_progress") });
  yield emit("response.in_progress", { response: base("in_progress") });

  /**
   * Whether the inner stream reported a real failure, and how the turn ended.
   *
   * The inner OpenAI transformers signal an upstream failure by putting an
   * `error` field on a chunk (see transformResponsesStream / passOpenAIStream),
   * and a truncation by a `finish_reason` of `length`/`content_filter`. Ignoring
   * both — the old behaviour — closed every turn with `response.completed`,
   * `status:"completed"`, so a Codex/Responses client read a failed or truncated
   * turn as a clean success: an agent stopped instead of retrying, and fallback
   * never saw the failure because it was invisible. Tracked here and turned into
   * the correct terminal event below.
   */
  let upstreamError: { message: string; type: string } | null = null;
  let finishReason: string | null = null;

  for await (const { data } of parseSSE(response)) {
    if (data === "[DONE]") break;
    let chunk: any;
    try { chunk = JSON.parse(data); } catch { continue; }
    if (chunk.model) model = chunk.model;
    // An upstream failure the inner transformer flagged. Recorded and the loop
    // ended, so the epilogue can emit response.failed rather than a fake success.
    if (chunk.error) {
      upstreamError = {
        message: typeof chunk.error.message === "string" ? chunk.error.message : "upstream stream failed",
        type: typeof chunk.error.type === "string" ? chunk.error.type : "upstream_error",
      };
      break;
    }
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta ?? {};
    if (typeof delta.content === "string" && delta.content) {
      yield openMessage();
      text += delta.content;
      yield emit("response.output_text.delta", { response_id: id, output_index: 0, content_index: 0, delta: delta.content, item_id: `msg_${id}` });
    }
    for (const call of delta.tool_calls ?? []) {
      const index = toolKeyFor(call, tools.size);
      let tool = tools.get(index);
      if (!tool) {
        tool = {
          // Brouter's own id; see `toolIdMinter`. A provider that renumbers its
          // calls each turn would otherwise give two calls one identity.
          id: mintToolId(call.id, index),
          name: call.function?.name || "",
          arguments: "",
          custom: false,
          localName: "",
          index: openedMessage ? index + 1 : index,
        };
        tools.set(index, tool);
        /**
         * How the tool was declared is looked up here for the opening event, and
         * again when the name arrives if it had not yet — the name is often only
         * in the first delta's `function.name`, and a gateway that omits it would
         * otherwise open the call with no identity at all.
         */
        applyIdentity(tool, identities);

        yield emit("response.output_item.added", {
          response_id: id,
          output_index: tool.index,
          item: tool.custom
            ? {
                id: tool.id,
                type: "custom_tool_call",
                status: "in_progress",
                call_id: tool.id,
                name: tool.localName,
                ...(tool.namespace ? { namespace: tool.namespace } : {}),
                input: "",
              }
            : {
                id: tool.id,
                type: "function_call",
                status: "in_progress",
                call_id: tool.id,
                name: tool.localName,
                ...(tool.namespace ? { namespace: tool.namespace } : {}),
                arguments: "",
              },
        });
      }
      // OpenAI normally sends the function name in the first delta only. Some
      // gateways repeat it, so retain the original rather than concatenating
      // `lookuplookup` into an unusable tool name.
      if (call.function?.name && !tool.name) {
        tool.name = call.function.name;
        // A late name means the opening event carried no identity, so the
        // payload events that follow it need one resolved now.
        applyIdentity(tool, identities);
      }
      if (typeof call.function?.arguments === "string" && call.function.arguments) {
        tool.arguments += call.function.arguments;
        /**
         * A freeform call streams raw input, not argument fragments. Codex
         * listens for `response.custom_tool_call_input.delta`; sending the
         * arguments-shaped event instead leaves it waiting for a payload that
         * never arrives, and the call hangs with no text and no result.
         */
        yield tool.custom
          ? emit("response.custom_tool_call_input.delta", {
              response_id: id,
              output_index: tool.index,
              delta: call.function.arguments,
              item_id: tool.id,
            })
          : emit("response.function_call_arguments.delta", {
              response_id: id,
              output_index: tool.index,
              delta: call.function.arguments,
              item_id: tool.id,
            });
      }
    }
    const usage = chunk.usage;
    if (usage) {
      promptTokens = usage.prompt_tokens ?? promptTokens;
      completionTokens = usage.completion_tokens ?? completionTokens;
    }
  }

  const output: any[] = [];
  if (openedMessage) {
    const item = { id: `msg_${id}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
    yield emit("response.content_part.done", { response_id: id, output_index: 0, content_index: 0, part: item.content[0], item_id: item.id });
    yield emit("response.output_item.done", { response_id: id, output_index: 0, item });
    output.push(item);
  }
  for (const tool of tools.values()) {
    /**
     * The call is closed the way it was opened, and a freeform call has one
     * extra event: its payload is finished with `custom_tool_call_input.done`
     * before the item itself completes. Codex reads the input from that event,
     * so omitting it delivers a `custom_tool_call` with an empty payload and the
     * tool runs on nothing.
     */
    const item: any = tool.custom
      ? {
          id: tool.id,
          type: "custom_tool_call",
          status: "completed",
          call_id: tool.id,
          name: tool.localName,
          ...(tool.namespace ? { namespace: tool.namespace } : {}),
          input: unwrapCustomToolInput(tool.arguments),
        }
      : {
          id: tool.id,
          type: "function_call",
          status: "completed",
          call_id: tool.id,
          name: tool.localName,
          ...(tool.namespace ? { namespace: tool.namespace } : {}),
          arguments: tool.arguments,
        };

    /**
     * The payload completes before the item does, and the item has to be closed
     * explicitly.
     *
     * A client that waits for `response.output_item.done` — which is the event
     * that says an item is finished — never sees the call end without this, and
     * hangs on a stream that has already delivered its arguments. That is not
     * theoretical: the reference implementation asserts exactly one
     * `output_item.done` per call, and Codex reads the freeform payload from
     * `custom_tool_call_input.done`, which is emitted first.
     */
    if (tool.custom) {
      yield emit("response.custom_tool_call_input.done", {
        response_id: id,
        output_index: tool.index,
        item_id: tool.id,
        input: item.input,
      });
    }
    yield emit("response.output_item.done", { response_id: id, output_index: tool.index, item });
    output.push(item);
  }

  /**
   * The terminal event says what actually happened.
   *
   * A real upstream failure closes as `response.failed` with the error, so a
   * Codex/Responses client surfaces it and fallback (via assembleCompletion,
   * which throws on it) can move to the next target — not a silent short answer.
   * A max-tokens/content-filter truncation closes as `response.incomplete` with
   * the reason. Only a genuinely finished turn is `response.completed`.
   */
  const usage = { input_tokens: promptTokens, output_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
  if (upstreamError) {
    yield emit("response.failed", {
      response: {
        ...base("failed", output),
        error: { code: upstreamError.type, message: upstreamError.message },
        usage,
      },
    });
    return;
  }
  const incompleteReason =
    finishReason === "length"
      ? "max_output_tokens"
      : finishReason === "content_filter"
        ? "content_filter"
        : null;
  if (incompleteReason) {
    yield emit("response.incomplete", {
      response: {
        ...base("incomplete", output),
        incomplete_details: { reason: incompleteReason },
        usage,
      },
    });
    return;
  }
  yield emit("response.completed", { response: { ...base("completed", output), usage } });
}

/**
 * Rebuild a whole chat completion from a stream of OpenAI chunks.
 *
 * Some upstreams only speak SSE and reject `stream:false` outright — the ChatGPT
 * Codex backend is one. A client that asked for a plain completion still has to
 * get one, so the stream is consumed here and folded back into the single object
 * it would have returned. Because every transformer in this file already emits
 * OpenAI chunks, one assembler covers every provider format.
 *
 * The input is treated as raw SSE text rather than as one frame per yield:
 * `passOpenAIStream` forwards whatever byte boundaries the upstream used, so a
 * `data:` line can arrive split across two chunks.
 */
export async function assembleCompletion(chunks: AsyncGenerator<string>): Promise<any> {
  let id = "";
  let model = "";
  let created = 0;
  let content = "";
  let reasoning = "";
  let refusal = "";
  let finishReason: string | null = null;
  let usage: any = null;
  let role = "assistant";
  /** index → accumulating tool call; deltas arrive keyed by position. */
  const toolCalls = new Map<number, any>();
  // An upstream that omits `index` would otherwise append each fragment as its
  // own call, inflating a single call into several.
  const toolKeyFor = toolKeyTracker();
  // Brouter's own ids, so a provider that renumbers each turn cannot make two
  // calls share one identity; see `toolIdMinter`.
  const mintToolId = toolIdMinter();

  const take = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (payload === "" || payload === "[DONE]") return;

    let chunk: any;
    try {
      chunk = JSON.parse(payload);
    } catch {
      // A partial frame that never completed carries nothing usable.
      return;
    }

    if (chunk.id) id = chunk.id;
    if (chunk.model) model = chunk.model;
    if (chunk.created) created = chunk.created;
    if (chunk.usage) usage = chunk.usage;

    /**
     * A chunk-level error ends the assembly as a failure.
     *
     * The transformers report an upstream failure this way rather than by
     * appending it to the text, so a caller folding a stream back into one
     * object has to notice it — otherwise a failed turn would be returned as a
     * short but successful completion, and fallback would never consider the
     * next target.
     */
    if (chunk.error) {
      throw new Error(chunk.error.message || "upstream stream failed");
    }

    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta ?? {};
    if (delta.role) role = delta.role;
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (typeof delta.refusal === "string") refusal += delta.refusal;

    for (const call of delta.tool_calls ?? []) {
      const index = toolKeyFor(call, toolCalls.size);
      const existing = toolCalls.get(index) ?? {
        // Minted once, when the call is first seen — the following deltas carry
        // only argument fragments and must keep this same identity.
        id: mintToolId(call.id, index),
        type: "function",
        function: { name: "", arguments: "" },
      };
      if (call.id && !existing.id) existing.id = call.id;
      if (call.type) existing.type = call.type;
      if (call.function?.name) existing.function.name = call.function.name;
      if (call.function?.arguments) existing.function.arguments += call.function.arguments;
      toolCalls.set(index, existing);
    }
  };

  let buffer = "";
  for await (const text of chunks) {
    buffer += text;
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) take(line);
  }
  if (buffer) take(buffer);

  const message: any = { role, content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (refusal) message.refusal = refusal;
  if (toolCalls.size > 0) {
    message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  }

  return {
    id: id || `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: created || Math.floor(Date.now() / 1000),
    model: model || "unknown",
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason ?? (message.tool_calls ? "tool_calls" : "stop"),
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

/**
 * Pass an OpenAI stream through untouched, reading what it carries as it goes.
 *
 * The bytes are yielded exactly as received — re-serialising would drop fields
 * this router does not model (tool calls, logprobs, refusals). Usage and the
 * termination state are read from a separate scan of the same text, so
 * observing them cannot corrupt it.
 *
 * What that scan exists for is the ending. Every upstream *should* close with a
 * `finish_reason` chunk and `[DONE]`, and the OpenAI transformers here are held
 * to that; this path was not, on the theory that a passthrough cannot be
 * improved on. It can, because the contract is about the ending, and an
 * upstream that just stops — a dropped socket, a proxy that closes the body, a
 * server that ends the response without a terminal event — leaves the client
 * holding a tool call that never resolved. Agent clients render that as a tool
 * use that was interrupted and stop there.
 *
 * So the ending is completed when it is missing: whatever finish reason the
 * chunks declared, or `stop` if they declared none, then `[DONE]`. Nothing is
 * emitted when the upstream said it properly, so a well-behaved provider's
 * stream reaches the client byte for byte.
 */
export async function* passOpenAIStream(
  response: Response,
  onUsage?: UsageSink
): AsyncGenerator<string> {
  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let usage: StreamUsage | null = null;
  // Only used to find whole `data:` lines; never re-emitted.
  let scan = "";
  /** What the upstream's own finish_reason chunks said, if it sent any. */
  let finishReason: string | null = null;
  let sawDone = false;
  /**
   * Whether this turn had a tool call in flight.
   *
   * Only read when the upstream dies without declaring a finish reason: the
   * turn was in the middle of a tool call, so `tool_calls` is what it ended on,
   * and a client that resolves its tool state off this reason needs it to match
   * what it was actually doing.
   */
  let sawToolCall = false;

  const inspect = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") {
      sawDone = true;
      return;
    }
    if (payload === "") return;
    try {
      const parsed = JSON.parse(payload);
      // The usage chunk arrives last and carries an empty choices array.
      // `readUsage` accepts either spelling — some compatible gateways forward
      // the Anthropic pair on an OpenAI-shaped stream.
      if (parsed?.usage) usage = readUsage(parsed.usage);
      if (parsed?.choices?.[0]?.delta?.tool_calls?.length) sawToolCall = true;
      const reason = parsed?.choices?.[0]?.finish_reason;
      if (typeof reason === "string" && reason) finishReason = reason;
    } catch {
      // A partial or non-JSON payload tells us nothing.
    }
  };

  /**
   * Close the framing the upstream left open, exactly once.
   *
   * Only the terminal events are added, and only when they are absent — a
   * stream that declared no finish reason gets `stop`, which is what an OpenAI
   * stream means when the model simply finished its turn. A turn that was
   * mid-tool-call gets `tool_calls` instead: that is what it ended on, and a
   * client resolves its pending tool state off this reason.
   */
  let closed = false;
  const close = function* (): Generator<string> {
    if (closed) return;
    closed = true;
    if (!finishReason) {
      yield `data: ${JSON.stringify({
        id: `chatcmpl-${Date.now()}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "unknown",
        choices: [{ index: 0, delta: {}, finish_reason: sawToolCall ? "tool_calls" : "stop" }],
      })}\n\n`;
    }
    if (!sawDone) yield "data: [DONE]\n\n";
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const text = decoder.decode(value, { stream: true });
      yield text;

      scan += text;
      const lines = scan.split("\n");
      scan = lines.pop() || "";
      for (const line of lines) inspect(line);
    }

    const tail = decoder.decode();
    if (tail) yield tail;
    inspect(scan + tail);

    yield* close();
  } catch (error) {
    /**
     * The upstream died mid-turn and the read threw.
     *
     * Without this the client got the bytes already forwarded and then nothing
     * — no `finish_reason`, no `[DONE]` — leaving a tool call it can never
     * resolve. This is the VSCode-agent surface, which is handed the upstream
     * stream raw, so the defect is visible there directly.
     *
     * The closing events are enqueued before the error propagates and survive
     * it; the throw is kept so the strategy layer still logs the failure and
     * can fall back for a non-streaming caller.
     */
    for (const event of close()) yield event;
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (usage) onUsage?.(usage);
}
