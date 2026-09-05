import type { CanonicalRequest, CanonicalMessage, CanonicalContentPart } from "../types.js";

/**
 * Canonical → Claude format
 */
export function toClaude(canonical: CanonicalRequest): any {
  const messages: any[] = [];

  for (const msg of canonical.messages) {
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
                  media_type: `image/${match[1]}`,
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
          input: JSON.parse(tc.function.arguments),
        });
      }
    }

    messages.push(claudeMsg);
  }

  const result: any = {
    model: canonical.model,
    messages,
    stream: canonical.stream,
  };

  // System prompt
  if (canonical.system) {
    result.system = canonical.system;
  }

  // Max tokens
  if (canonical.max_tokens) {
    result.max_tokens = canonical.max_tokens;
  }

  // Temperature
  if (canonical.temperature !== undefined) {
    result.temperature = canonical.temperature;
  }

  // Top_p
  if (canonical.top_p !== undefined) {
    result.top_p = canonical.top_p;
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
      budget_tokens: canonical.max_tokens,
    };
  }

  return result;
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
  const toolCalls: any[] = [];

  for (const block of response.content || []) {
    if (block.type === "text") {
      text += block.text;
    }
    if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input),
        },
      });
    }
  }

  const message: any = {
    role: "assistant",
    content: text || null,
  };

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
        finish_reason: response.stop_reason === "end_turn" ? "stop" : response.stop_reason,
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
