import type { CanonicalRequest, CanonicalMessage, CanonicalContentPart } from "../types.js";

/**
 * OpenAI format → Canonical
 */
export function fromOpenAI(body: any): CanonicalRequest {
  const canonical: CanonicalRequest = {
    model: body.model,
    messages: [],
    stream: body.stream || false,
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
    _passthrough: {},
  };

  // Extract system message
  const systemMsgs = body.messages?.filter((m: any) => m.role === "system") || [];
  if (systemMsgs.length > 0) {
    canonical.system = systemMsgs.map((m: any) => m.content).join("\n\n");
  }

  // Convert messages
  canonical.messages = (body.messages || [])
    .filter((m: any) => m.role !== "system")
    .map((m: any) => {
      const msg: CanonicalMessage = {
        role: m.role,
        content: m.content,
        name: m.name,
      };

      // Tool calls
      if (m.tool_calls) {
        msg.toolCalls = m.tool_calls;
      }

      // Tool result (function message)
      if (m.role === "tool" && m.tool_call_id) {
        msg.toolCallId = m.tool_call_id;
      }

      return msg;
    });

  // Tools
  if (body.tools) {
    canonical.tools = body.tools;
  }

  if (body.tool_choice) {
    canonical.tool_choice = body.tool_choice;
  }

  return canonical;
}

/**
 * Canonical → OpenAI format
 */
export function toOpenAI(canonical: CanonicalRequest): any {
  const messages: any[] = [];

  // Add system message first
  if (canonical.system) {
    messages.push({
      role: "system",
      content: canonical.system,
    });
  }

  // Convert messages
  for (const msg of canonical.messages) {
    const openaiMsg: any = {
      role: msg.role,
      content: msg.content,
    };

    if (msg.name) openaiMsg.name = msg.name;
    if (msg.toolCalls) openaiMsg.tool_calls = msg.toolCalls;

    // Tool result
    if (msg.toolCallId) {
      openaiMsg.role = "tool";
      openaiMsg.tool_call_id = msg.toolCallId;
    }

    messages.push(openaiMsg);
  }

  const result: any = {
    model: canonical.model,
    messages,
    stream: canonical.stream,
  };

  if (canonical.max_tokens) result.max_tokens = canonical.max_tokens;
  if (canonical.temperature !== undefined) result.temperature = canonical.temperature;
  if (canonical.top_p !== undefined) result.top_p = canonical.top_p;
  if (canonical.tools) result.tools = canonical.tools;
  if (canonical.tool_choice) result.tool_choice = canonical.tool_choice;

  return result;
}

/**
 * Parse OpenAI response → canonical usage
 */
export function parseOpenAIUsage(response: any): {
  promptTokens: number;
  completionTokens: number;
} {
  return {
    promptTokens: response.usage?.prompt_tokens || 0,
    completionTokens: response.usage?.completion_tokens || 0,
  };
}
