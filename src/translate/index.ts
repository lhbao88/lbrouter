import type { ProviderFormat, TokenUsage } from "../types.js";
import { fromOpenAI, toOpenAI, parseOpenAIUsage } from "./openai.js";
import { fromClaudeRequest, toClaude, fromClaude, parseClaudeUsage } from "./claude.js";
import { toGemini, fromGemini, parseGeminiUsage } from "./gemini.js";
import { toResponses, fromResponses, parseResponsesUsage } from "./responses.js";
import {
  transformClaudeStream,
  transformGeminiStream,
  transformResponsesStream,
  passOpenAIStream,
  type UsageSink,
} from "./stream.js";

/**
 * Translate request: inbound format → canonical → outbound format
 *
 * `defaultReasoningEffort` is the target provider's own fallback level, sent
 * when the caller named none. It applies to the two formats that have a place
 * to put it; the others ignore it. See `ProviderTransport`.
 */
export function translateRequest(
  body: any,
  inboundFormat: ProviderFormat,
  outboundFormat: ProviderFormat,
  defaultReasoningEffort?: string,
  /**
   * `autoCache` marks an Anthropic body for prompt caching when the caller sent
   * no breakpoints of its own. Off by default so a pure translation — a test,
   * a replay — is not rewritten; the strategy layer passes the operator's
   * setting.
   */
  options: { autoCache?: boolean; cacheFirstTurn?: boolean; cacheTtlLong?: boolean; carryReasoning?: boolean } = {}
): any {
  // Step 1: inbound → canonical
  // Public clients use chat completions or Anthropic Messages; the rest are
  // currently outbound-only formats.
  const canonical = inboundFormat === "claude" ? fromClaudeRequest(body) : fromOpenAI(body);

  // Step 2: canonical → outbound
  if (outboundFormat === "openai") {
    return toOpenAI(canonical, defaultReasoningEffort, {
      carryReasoning: options.carryReasoning,
    });
  } else if (outboundFormat === "openai-responses") {
    /**
     * Not an alias for "openai".
     *
     * /responses takes `input`, `instructions` and `max_output_tokens`, and
     * schema-validates the body — a chat-completions payload is a flat 400. This
     * branch is what makes the OAuth `codex` provider work at all.
     */
    return toResponses(canonical, defaultReasoningEffort);
  } else if (outboundFormat === "claude") {
    return toClaude(canonical, {
      autoCache: options.autoCache,
      cacheFirstTurn: options.cacheFirstTurn,
      cacheTtlLong: options.cacheTtlLong,
    });
  } else if (outboundFormat === "gemini") {
    return toGemini(canonical);
  }

  return toOpenAI(canonical); // Default fallback
}

/**
 * Translate response: provider format → OpenAI format (canonical)
 */
export function translateResponse(response: any, providerFormat: ProviderFormat): any {
  if (providerFormat === "openai") {
    return response; // Already OpenAI format
  } else if (providerFormat === "openai-responses") {
    // `output: [...]` with no `choices`, so a client reading choices[0] sees
    // nothing at all until this runs.
    return fromResponses(response);
  } else if (providerFormat === "claude") {
    return fromClaude(response);
  } else if (providerFormat === "gemini") {
    return fromGemini(response);
  }

  return response; // Fallback
}

/**
 * Get stream transformer for provider format.
 * Every transformer takes an optional sink that receives the token counts once
 * the stream ends, since streamed usage is only known at the very end.
 */
export function getStreamTransformer(
  providerFormat: ProviderFormat
): (response: Response, onUsage?: UsageSink) => AsyncGenerator<string> {
  if (providerFormat === "claude") {
    return transformClaudeStream;
  } else if (providerFormat === "gemini") {
    return transformGeminiStream;
  } else if (providerFormat === "openai-responses") {
    // Typed Responses events, which no OpenAI client can read.
    return transformResponsesStream;
  }

  // OpenAI and others
  return passOpenAIStream;
}

export type { UsageSink, StreamUsage } from "./stream.js";

/**
 * Parse usage tokens from a non-streaming response.
 * Streamed responses report usage through the transformer's sink instead.
 */
export function parseUsage(
  response: any,
  providerFormat: ProviderFormat
): TokenUsage {
  if (providerFormat === "openai") {
    return parseOpenAIUsage(response);
  } else if (providerFormat === "openai-responses") {
    // input_tokens/output_tokens, not prompt_tokens/completion_tokens.
    return parseResponsesUsage(response);
  } else if (providerFormat === "claude") {
    return parseClaudeUsage(response);
  } else if (providerFormat === "gemini") {
    return parseGeminiUsage(response);
  }

  return { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}
