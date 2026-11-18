/**
 * Context-window sizes for models, so routing can keep a request that is too
 * long for a small member away from it *before* the upstream rejects it.
 *
 * The upstream catalogues this router scans sometimes carry the number, but most
 * of that is discarded on the way to `ModelInfo` (only `{id, name}` survives).
 * This table is the curated backstop, plus the hook that lets a scanned
 * `contextWindow` win over it.
 *
 * The values are best-effort and conservative. A model whose window is not here
 * and was not discovered returns `null`, which callers read as "unknown, do not
 * reorder" — never as "small", so a missing entry can only make the feature miss,
 * not mis-route.
 */

/** Exact ids, checked first so a specific model always beats a family rule. */
const CONTEXT_BY_ID: Record<string, number> = {
  // Anthropic
  "claude-sonnet-4-5": 200_000,
  "claude-opus-4-5": 200_000,
  "claude-haiku-4-5": 200_000,
  "claude-sonnet-4": 200_000,
  "claude-opus-4": 200_000,
  "claude-haiku-4": 200_000,
  "claude-3-7-sonnet": 200_000,
  "claude-3-5-sonnet": 200_000,
  "claude-3-5-haiku": 200_000,
  // OpenAI
  "gpt-4o": 128_000,
  "gpt-4o-mini": 128_000,
  "gpt-4.1": 1_047_576,
  "gpt-4.1-mini": 1_047_576,
  "gpt-4.1-nano": 1_047_576,
  "gpt-4-turbo": 128_000,
  "gpt-3.5-turbo": 16_385,
  // Gemini
  "gemini-2.5-pro": 1_048_576,
  "gemini-2.5-flash": 1_048_576,
  "gemini-2.0-flash": 1_048_576,
  "gemini-1.5-pro": 2_097_152,
  "gemini-1.5-flash": 1_048_576,
  // DeepSeek
  "deepseek-chat": 64_000,
  "deepseek-reasoner": 64_000,
  // Grok
  "grok-4": 128_000,
  "grok-3": 128_000,
  "grok-2": 128_000,
};

/**
 * Family rules, applied in order to ids not matched exactly. A single `family`
 * may cover several model spellings; the first regex that matches wins, so more
 * specific rules must come before broader ones.
 */
const CONTEXT_BY_FAMILY: Array<{ test: RegExp; tokens: number }> = [
  // 1M-context models before the generic family rule that would call them 200k.
  { test: /claude[^/]*(?:\b|[-_.])(?:opus|sonnet)[^/]*(?:-1m|\b1m\b)/i, tokens: 1_000_000 },
  { test: /gemini-3/i, tokens: 1_048_576 },
  { test: /gemini-2\.[05]/i, tokens: 1_048_576 },
  { test: /claude/i, tokens: 200_000 },
  { test: /gpt-5/i, tokens: 400_000 },
  { test: /^o[134]/i, tokens: 200_000 }, // o1/o3/o4-mini reasoning models
  { test: /gpt-4\.1|gpt-4o/i, tokens: 128_000 },
  { test: /gpt-4/i, tokens: 128_000 },
  { test: /gpt-3\.5/i, tokens: 16_385 },
  { test: /deepseek/i, tokens: 64_000 },
  { test: /grok/i, tokens: 128_000 },
  { test: /^qwen2\.5|^qwen3/i, tokens: 128_000 },
  { test: /^qwen/i, tokens: 32_768 },
  { test: /llama-3\.1|llama-3\.2|llama-3\.3|llama-4/i, tokens: 128_000 },
  { test: /llama-3/i, tokens: 8_192 },
  { test: /mistral/i, tokens: 128_000 },
  { test: /gemini/i, tokens: 1_048_576 },
];

/**
 * The context window for a model id, or null when unknown.
 *
 * A scanned `discovered` value (from the provider's catalogue) is authoritative
 * and returned as-is; otherwise the exact-id table, then the family rules, are
 * consulted. Null means "do not reorder on this member".
 */
export function resolveContextWindow(modelId: string, discovered?: number | null): number | null {
  if (typeof discovered === "number" && discovered > 0) return discovered;
  const id = modelId.toLowerCase();
  if (CONTEXT_BY_ID[id]) return CONTEXT_BY_ID[id];
  for (const rule of CONTEXT_BY_FAMILY) {
    if (rule.test.test(id)) return rule.tokens;
  }
  return null;
}
