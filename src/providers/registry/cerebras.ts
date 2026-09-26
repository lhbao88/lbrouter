import type { RegistryEntry } from "../../types.js";

/**
 * Cerebras — the fastest inference for open-weight models, with a free tier
 * (create a key at cloud.cerebras.ai, no card). OpenAI-compatible. The bare
 * /models list is auth-gated (403), so a scan needs the key first; the curated
 * ids below let a test connect immediately.
 */
export default {
  id: "cerebras",
  alias: "cb",
  category: "apikey",
  display: {
    name: "Cerebras",
    icon: "bolt",
    color: "#F15A22",
    website: "https://cloud.cerebras.ai",
  },
  apiKeyUrl: "https://cloud.cerebras.ai/platform/apikeys",
  note: "Free tier — create a key at cloud.cerebras.ai (no credit card). Extremely fast, but a small daily token budget.",
  transport: {
    baseUrl: "https://api.cerebras.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.cerebras.ai/v1/models",
  },
  models: [
    { id: "llama-3.3-70b", name: "Llama 3.3 70B" },
    { id: "llama3.1-8b", name: "Llama 3.1 8B" },
    { id: "qwen-3-235b-a22b-instruct-2507", name: "Qwen3 235B" },
  ],
} satisfies RegistryEntry;
