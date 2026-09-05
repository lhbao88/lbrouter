import type { ProviderFormat } from "../types.js";
import { fromOpenAI, toOpenAI, parseOpenAIUsage } from "./openai.js";
import { toClaude, fromClaude, parseClaudeUsage } from "./claude.js";
import { toGemini, fromGemini, parseGeminiUsage } from "./gemini.js";
import {
  transformClaudeStream,
  transformGeminiStream,
  passOpenAIStream,
  type UsageSink,
} from "./stream.js";

/**
 * Translate request: inbound format → canonical → outbound format
 */
export function translateRequest(
  body: any,
  inboundFormat: ProviderFormat,
  outboundFormat: ProviderFormat
): any {
  // Step 1: inbound → canonical
  let canonical;
  if (inboundFormat === "openai" || inboundFormat === "openai-responses") {
    canonical = fromOpenAI(body);
  } else {
    // Claude/Gemini inbound not implemented yet (clients use OpenAI format)
    canonical = fromOpenAI(body);
  }

  // Step 2: canonical → outbound
  if (outboundFormat === "openai" || outboundFormat === "openai-responses") {
    return toOpenAI(canonical);
  } else if (outboundFormat === "claude") {
    return toClaude(canonical);
  } else if (outboundFormat === "gemini") {
    return toGemini(canonical);
  }

  return toOpenAI(canonical); // Default fallback
}

/**
 * Translate response: provider format → OpenAI format (canonical)
 */
export function translateResponse(response: any, providerFormat: ProviderFormat): any {
  if (providerFormat === "openai" || providerFormat === "openai-responses") {
    return response; // Already OpenAI format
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
): { promptTokens: number; completionTokens: number } {
  if (providerFormat === "openai" || providerFormat === "openai-responses") {
    return parseOpenAIUsage(response);
  } else if (providerFormat === "claude") {
    return parseClaudeUsage(response);
  } else if (providerFormat === "gemini") {
    return parseGeminiUsage(response);
  }

  return { promptTokens: 0, completionTokens: 0 };
}
