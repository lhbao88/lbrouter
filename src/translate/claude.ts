import type { CanonicalRequest, CanonicalContentPart } from "../types.js";
import { contentToText } from "./openai.js";

/**
 * Anthropic requires max_tokens on every Messages request and rejects the call
 * without it. OpenAI treats it as optional, so most clients omit it — which
 * turned every such request into a 400 from Claude.
 */
const DEFAULT_MAX_TOKENS = 4096;

/**
 * Canonical → Claude format
 */
export function toClaude(canonical: CanonicalRequest): any {
  const messages: any[] = [];
  /** Mid-conversation system turns; Claude has no such role in `messages`. */
  const extraSystem: string[] = [];

  for (const msg of canonical.messages) {
    /**
     * A system message that appears mid-conversation cannot stay one: Claude's
     * messages array accepts only user and assistant. Fold it into the system
     * prompt rather than sending a role the API rejects outright.
     */
    if (msg.role === "system") {
      const text = contentToText(msg.content);
      if (text) extraSystem.push(text);
      continue;
    }

    /**
     * An OpenAI tool result is its own `role:"tool"` message. Claude expresses
     * the same thing as a tool_result block inside a *user* turn, so passing the
     * role straight through produced a 400 and broke every tool-using
     * conversation on the second round trip.
     */
    if (msg.role === "tool" || msg.toolCallId) {
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.toolCallId,
            content: contentToText(msg.content),
          },
        ],
      });
      continue;
    }

    const claudeMsg: any = {
      role: msg.role,
      content: [],
    };

    // Convert content
    if (typeof msg.content === "string") {
      claudeMsg.content = msg.content;
    } else if (Array.isArray(msg.content)) {
      claudeMsg.content = msg.content.map((part: CanonicalContentPart) => {
        if (part.type === "text") {
          return { type: "text", text: part.text };
        }
        if (part.type === "image_url") {
          // Claude uses image blocks with base64 or URL
          const imageUrl = part.image_url?.url || "";
          if (imageUrl.startsWith("data:")) {
            // Extract base64
            const match = imageUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/);
            if (match) {
              return {
                type: "image",
                source: {
                  type: "base64",
                  // Claude names it "image/jpeg"; a data URL may say "image/jpg".
                  media_type: `image/${match[1] === "jpg" ? "jpeg" : match[1]}`,
                  data: match[2],
                },
              };
            }
          }
          // URL (Claude also supports URL in some cases)
          return {
            type: "image",
            source: { type: "url", url: imageUrl },
          };
        }
        if (part.type === "tool_use") {
          return {
            type: "tool_use",
            id: part.tool_use?.id,
            name: part.tool_use?.name,
            input: part.tool_use?.input,
          };
        }
        if (part.type === "tool_result") {
          return {
            type: "tool_result",
            tool_use_id: part.tool_result?.tool_call_id,
            content: part.tool_result?.content,
          };
        }
        return part;
      });
    }

    // Tool calls → content blocks
    if (msg.toolCalls) {
      if (!Array.isArray(claudeMsg.content)) {
        claudeMsg.content = claudeMsg.content ? [{ type: "text", text: claudeMsg.content }] : [];
      }
      for (const tc of msg.toolCalls) {
        claudeMsg.content.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: safeParseArguments(tc.function.arguments),
        });
      }
    }

    messages.push(claudeMsg);
  }

  const result: any = {
    model: canonical.model,
    messages,
    stream: canonical.stream,
    // Required by the API, so always sent.
    max_tokens: canonical.max_tokens || DEFAULT_MAX_TOKENS,
  };

  // System prompt
  const system = [canonical.system, ...extraSystem].filter(Boolean).join("\n\n");
  if (system) {
    result.system = system;
  }

  // Temperature
  if (canonical.temperature !== undefined) {
    result.temperature = canonical.temperature;
  }

  // Top_p
  if (canonical.top_p !== undefined) {
    result.top_p = canonical.top_p;
  }

  // Anthropic names stop sequences differently, and rejects OpenAI's `stop`.
  const stop = (canonical._passthrough as any)?.stop;
  if (stop) {
    result.stop_sequences = Array.isArray(stop) ? stop : [stop];
  }

  // Tools
  if (canonical.tools) {
    result.tools = canonical.tools.map((t: any) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));
  }

  // Tool choice
  if (canonical.tool_choice) {
    if (canonical.tool_choice === "auto") {
      result.tool_choice = { type: "auto" };
    } else if (canonical.tool_choice === "required") {
      result.tool_choice = { type: "any" };
    } else if (typeof canonical.tool_choice === "object" && canonical.tool_choice.function) {
      result.tool_choice = {
        type: "tool",
        name: canonical.tool_choice.function.name,
      };
    }
  }

  // Thinking (Anthropic extended reasoning)
  if (canonical.reasoning) {
    result.thinking = {
      type: canonical.reasoning.type,
      // Must be strictly below max_tokens, or the request is rejected.
      budget_tokens: Math.max(1024, Math.floor(result.max_tokens * 0.8)),
    };
  }

  return result;
}

/**
 * Tool arguments arrive as a JSON *string* and models do sometimes emit one that
 * does not parse. Throwing here aborts the request inside the translator, where
 * the router reads it as a connection failure and retries the identical body
 * against every other connection in turn.
 */
function safeParseArguments(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object") return args as Record<string, unknown>;
  if (typeof args !== "string" || args.trim() === "") return {};
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Claude's stop reasons in OpenAI's vocabulary — clients switch on these. */
function mapStopReason(reason: string | null | undefined): string | null {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    default:
      return reason ?? null;
  }
}

/**
 * Claude → Canonical (for responses)
 */
export function fromClaude(response: any): any {
  // Claude streaming uses different format — handle in stream.ts
  // For non-streaming, convert to OpenAI-like format
  const usage = {
    prompt_tokens: response.usage?.input_tokens || 0,
    completion_tokens: response.usage?.output_tokens || 0,
    total_tokens:
      (response.usage?.input_tokens || 0) + (response.usage?.output_tokens || 0),
  };

  // Convert content blocks to text
  let text = "";
  let reasoning = "";
  const toolCalls: any[] = [];

  for (const block of response.content || []) {
    if (block.type === "text") {
      text += block.text;
    }
    // Extended thinking arrives as its own block type; without this the whole
    // reply looks empty whenever the model only produced reasoning.
    if (block.type === "thinking" && block.thinking) {
      reasoning += block.thinking;
    }
    if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const message: any = {
    role: "assistant",
    content: text || null,
  };

  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  return {
    id: response.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: response.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapStopReason(response.stop_reason),
      },
    ],
    usage,
  };
}

/**
 * Parse Claude response usage
 */
export function parseClaudeUsage(response: any): {
  promptTokens: number;
  completionTokens: number;
} {
  return {
    promptTokens: response.usage?.input_tokens || 0,
    completionTokens: response.usage?.output_tokens || 0,
  };
}
