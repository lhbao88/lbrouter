/**
 * Stream transformation utilities for SSE (Server-Sent Events)
 */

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
}
export type UsageSink = (usage: StreamUsage) => void;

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

  // Claude reports input tokens on message_start and output tokens on
  // message_delta, so both halves have to be stitched together.
  let promptTokens = 0;
  let completionTokens = 0;

  for await (const { event, data } of parseSSE(response)) {
    if (data === "[DONE]") {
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
        promptTokens = usage.input_tokens ?? 0;
        completionTokens = usage.output_tokens ?? completionTokens;
      }
      continue;
    }

    if (event === "content_block_delta") {
      const delta = claudeChunk.delta;
      if (delta?.type === "text_delta") yield chunk({ content: delta.text }, null);
      continue;
    }

    if (event === "message_delta") {
      if (claudeChunk.usage?.output_tokens !== undefined) {
        completionTokens = claudeChunk.usage.output_tokens;
      }
      const stopReason = claudeChunk.delta?.stop_reason;
      if (stopReason) {
        yield chunk({}, stopReason === "end_turn" ? "stop" : stopReason);
      }
      continue;
    }

    if (event === "message_stop") {
      yield "data: [DONE]\n\n";
      break;
    }
  }

  onUsage?.({ promptTokens, completionTokens });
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
      promptTokens = meta.promptTokenCount ?? promptTokens;
      completionTokens = meta.candidatesTokenCount ?? completionTokens;
    }

    const candidate = payload.candidates?.[0];
    if (!candidate) continue;

    for (const part of candidate.content?.parts ?? []) {
      if (part.text) yield chunk({ content: part.text }, null);
    }

    // Gemini says STOP for a normal end; anything else is a real stop reason
    // (SAFETY, MAX_TOKENS, RECITATION) the client needs to see.
    if (candidate.finishReason && candidate.finishReason !== "STOP") {
      yield chunk({}, candidate.finishReason.toLowerCase());
    }
  }

  yield "data: [DONE]\n\n";
  onUsage?.({ promptTokens, completionTokens });
}

/**
 * Pass an OpenAI stream through untouched, reading usage as it goes.
 *
 * The bytes are yielded exactly as received — re-serialising would drop fields
 * this router does not model (tool calls, logprobs, refusals). Usage is read
 * from a separate scan of the same text, so observing it cannot corrupt it.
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

  const inspect = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]" || payload === "") return;
    try {
      const parsed = JSON.parse(payload);
      // The usage chunk arrives last and carries an empty choices array.
      if (parsed?.usage) {
        usage = {
          promptTokens: parsed.usage.prompt_tokens ?? 0,
          completionTokens: parsed.usage.completion_tokens ?? 0,
        };
      }
    } catch {
      // A partial or non-JSON payload tells us nothing about usage.
    }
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
  } finally {
    reader.releaseLock();
  }

  if (usage) onUsage?.(usage);
}
