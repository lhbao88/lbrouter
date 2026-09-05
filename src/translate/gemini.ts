import type { CanonicalRequest } from "../types.js";

/**
 * Canonical → Gemini format
 */
export function toGemini(canonical: CanonicalRequest): any {
  const contents: any[] = [];

  // System instruction (separate field in Gemini)
  const systemInstruction = canonical.system
    ? { parts: [{ text: canonical.system }] }
    : undefined;

  // Convert messages
  for (const msg of canonical.messages) {
    const parts: any[] = [];

    if (typeof msg.content === "string") {
      parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text") {
          parts.push({ text: part.text });
        }
        if (part.type === "image_url") {
          const imageUrl = part.image_url?.url || "";
          if (imageUrl.startsWith("data:")) {
            // Extract base64
            const match = imageUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/);
            if (match) {
              parts.push({
                inline_data: {
                  mime_type: `image/${match[1]}`,
                  data: match[2],
                },
              });
            }
          }
        }
      }
    }

    contents.push({
      role: msg.role === "assistant" ? "model" : "user",
      parts,
    });
  }

  const result: any = {
    contents,
  };

  if (systemInstruction) {
    result.systemInstruction = systemInstruction;
  }

  // Generation config
  const generationConfig: any = {};
  if (canonical.max_tokens) generationConfig.maxOutputTokens = canonical.max_tokens;
  if (canonical.temperature !== undefined) generationConfig.temperature = canonical.temperature;
  if (canonical.top_p !== undefined) generationConfig.topP = canonical.top_p;

  if (Object.keys(generationConfig).length > 0) {
    result.generationConfig = generationConfig;
  }

  // Tools (Gemini function calling)
  if (canonical.tools) {
    result.tools = [
      {
        function_declarations: canonical.tools.map((t: any) => ({
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters,
        })),
      },
    ];
  }

  return result;
}

/**
 * Gemini → Canonical (for responses)
 */
export function fromGemini(response: any): any {
  const candidate = response.candidates?.[0];
  if (!candidate) {
    return {
      id: "gemini-" + Date.now(),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: response.modelVersion || "gemini",
      choices: [],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }

  const content = candidate.content;
  let text = "";
  const toolCalls: any[] = [];

  for (const part of content?.parts || []) {
    if (part.text) {
      text += part.text;
    }
    if (part.functionCall) {
      toolCalls.push({
        id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
        type: "function",
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {}),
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

  const usage = {
    prompt_tokens: response.usageMetadata?.promptTokenCount || 0,
    completion_tokens: response.usageMetadata?.candidatesTokenCount || 0,
    total_tokens: response.usageMetadata?.totalTokenCount || 0,
  };

  return {
    id: "gemini-" + Date.now(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: response.modelVersion || "gemini",
    choices: [
      {
        index: 0,
        message,
        finish_reason: candidate.finishReason?.toLowerCase() || "stop",
      },
    ],
    usage,
  };
}

/**
 * Parse Gemini response usage
 */
export function parseGeminiUsage(response: any): {
  promptTokens: number;
  completionTokens: number;
} {
  return {
    promptTokens: response.usageMetadata?.promptTokenCount || 0,
    completionTokens: response.usageMetadata?.candidatesTokenCount || 0,
  };
}
