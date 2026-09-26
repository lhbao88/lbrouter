import type { RegistryEntry } from "../../types.js";

/**
 * Nebius AI Studio — inference host for open-weight models, with a signup credit.
 * OpenAI-compatible, API-key only. /models is auth-gated (401), so the curated
 * ids below let a test connect before a scan refreshes them.
 */
export default {
  id: "nebius",
  alias: "nebius",
  category: "apikey",
  display: {
    name: "Nebius AI",
    icon: "cloud",
    color: "#1D4ED8",
    website: "https://studio.nebius.ai",
  },
  apiKeyUrl: "https://studio.nebius.ai/settings/api-keys",
  note: "Gives a signup credit. Inference over open-weight models; ids are `vendor/model`.",
  transport: {
    baseUrl: "https://api.studio.nebius.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.studio.nebius.ai/v1/models",
  },
  models: [
    { id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3" },
    { id: "meta-llama/Llama-3.3-70B-Instruct", name: "Llama 3.3 70B" },
    { id: "Qwen/Qwen2.5-72B-Instruct", name: "Qwen2.5 72B" },
  ],
} satisfies RegistryEntry;
