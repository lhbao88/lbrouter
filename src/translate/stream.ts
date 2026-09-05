/**
 * Stream transformation utilities for SSE (Server-Sent Events)
 */

/**
 * Parse SSE lines from stream
 */
export async function* parseSSE(
  response: Response
): AsyncGenerator<{ event: string; data: string }> {
  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      let event = "";
      let data = "";

      for (const line of lines) {
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          data = line.slice(5).trim();
        } else if (line === "") {
          // Empty line = end of message
          if (data) {
            yield { event, data };
            event = "";
            data = "";
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Transform Claude stream to OpenAI format
 */
export async function* transformClaudeStream(
  response: Response
): AsyncGenerator<string> {
  for await (const { event, data } of parseSSE(response)) {
    if (data === "[DONE]") {
      yield "data: [DONE]\n\n";
      break;
    }

    try {
      const claudeChunk = JSON.parse(data);

      // Handle different Claude event types
      if (event === "message_start") {
        // Initial message metadata
        continue;
      }

      if (event === "content_block_start") {
        // Start of content block
        continue;
      }

      if (event === "content_block_delta") {
        // Text delta
        const delta = claudeChunk.delta;
        if (delta?.type === "text_delta") {
          const openaiChunk = {
            id: "chatcmpl-" + Date.now(),
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: "claude",
            choices: [
              {
                index: 0,
                delta: { content: delta.text },
                finish_reason: null,
              },
            ],
          };
          yield `data: ${JSON.stringify(openaiChunk)}\n\n`;
        }
      }

      if (event === "message_delta") {
        // Final message delta with stop reason
        const stopReason = claudeChunk.delta?.stop_reason;
        if (stopReason) {
          const openaiChunk = {
            id: "chatcmpl-" + Date.now(),
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: "claude",
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: stopReason === "end_turn" ? "stop" : stopReason,
              },
            ],
          };
          yield `data: ${JSON.stringify(openaiChunk)}\n\n`;
        }
      }

      if (event === "message_stop") {
        yield "data: [DONE]\n\n";
        break;
      }
    } catch (error) {
      console.error("[transformClaudeStream] Parse error:", error);
    }
  }
}

/**
 * Transform Gemini stream to OpenAI format
 */
export async function* transformGeminiStream(
  response: Response
): AsyncGenerator<string> {
  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // Gemini streaming returns JSON objects separated by newlines
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (!line.trim()) continue;

        try {
          const geminiChunk = JSON.parse(line);
          const candidate = geminiChunk.candidates?.[0];
          if (!candidate) continue;

          const content = candidate.content;
          const parts = content?.parts || [];

          for (const part of parts) {
            if (part.text) {
              const openaiChunk = {
                id: "chatcmpl-" + Date.now(),
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: "gemini",
                choices: [
                  {
                    index: 0,
                    delta: { content: part.text },
                    finish_reason: null,
                  },
                ],
              };
              yield `data: ${JSON.stringify(openaiChunk)}\n\n`;
            }
          }

          // Check finish reason
          if (candidate.finishReason && candidate.finishReason !== "STOP") {
            const openaiChunk = {
              id: "chatcmpl-" + Date.now(),
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "gemini",
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: candidate.finishReason.toLowerCase(),
                },
              ],
            };
            yield `data: ${JSON.stringify(openaiChunk)}\n\n`;
          }
        } catch (error) {
          console.error("[transformGeminiStream] Parse error:", error);
        }
      }
    }

    yield "data: [DONE]\n\n";
  } finally {
    reader.releaseLock();
  }
}

/**
 * Pass-through OpenAI stream (no transformation needed)
 */
export async function* passOpenAIStream(response: Response): AsyncGenerator<string> {
  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      yield decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
