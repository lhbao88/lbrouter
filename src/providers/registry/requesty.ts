import type { RegistryEntry } from "../../types.js";

/**
 * Requesty — an OpenRouter-style aggregator (one key, one endpoint fronting many
 * vendors, `vendor/model` ids) that gives signup credit. OpenAI-compatible,
 * API-key only. Working /models at router.requesty.ai; a scan folds in the full
 * catalogue.
 */
export default {
  id: "requesty",
  alias: "rq",
  category: "apikey",
  display: {
    name: "Requesty",
    icon: "alt_route",
    color: "#6366F1",
    website: "https://requesty.ai",
  },
  apiKeyUrl: "https://app.requesty.ai/api-keys",
  note: "Aggregator like OpenRouter, gives signup credit. Model ids are `vendor/model`; a scan folds in the full catalogue.",
  transport: {
    baseUrl: "https://router.requesty.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://router.requesty.ai/v1/models",
  },
  models: [
    { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4 (via Requesty)" },
    { id: "openai/gpt-4o", name: "GPT-4o (via Requesty)" },
    { id: "deepseek/deepseek-chat", name: "DeepSeek Chat (via Requesty)" },
  ],
} satisfies RegistryEntry;
