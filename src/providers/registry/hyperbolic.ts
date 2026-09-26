import type { RegistryEntry } from "../../types.js";

/**
 * Hyperbolic — low-cost inference for open-weight models, with a signup credit.
 * OpenAI-compatible, API-key only. /models is auth-gated (401), so the curated
 * ids below let a test connect before a scan refreshes them.
 */
export default {
  id: "hyperbolic",
  alias: "hb",
  category: "apikey",
  display: {
    name: "Hyperbolic",
    icon: "blur_on",
    color: "#10B981",
    website: "https://hyperbolic.xyz",
  },
  apiKeyUrl: "https://app.hyperbolic.xyz/settings",
  note: "Gives a signup credit. Inference over open-weight models.",
  transport: {
    baseUrl: "https://api.hyperbolic.xyz/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.hyperbolic.xyz/v1/models",
  },
  models: [
    { id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3" },
    { id: "meta-llama/Llama-3.3-70B-Instruct", name: "Llama 3.3 70B" },
    { id: "Qwen/Qwen2.5-72B-Instruct", name: "Qwen2.5 72B" },
  ],
} satisfies RegistryEntry;
