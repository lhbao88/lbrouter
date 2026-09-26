import type { RegistryEntry } from "../../types.js";

/**
 * SambaNova Cloud — very fast inference for open-weight models, with a free tier
 * (create a key at cloud.sambanova.ai, no card). OpenAI-compatible.
 */
export default {
  id: "sambanova",
  alias: "sn",
  category: "apikey",
  display: {
    name: "SambaNova",
    icon: "speed",
    color: "#EE7623",
    website: "https://cloud.sambanova.ai",
  },
  apiKeyUrl: "https://cloud.sambanova.ai/apis",
  note: "Free tier — create a key at cloud.sambanova.ai (no credit card).",
  transport: {
    baseUrl: "https://api.sambanova.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.sambanova.ai/v1/models",
  },
  models: [
    { id: "Meta-Llama-3.3-70B-Instruct", name: "Llama 3.3 70B" },
    { id: "DeepSeek-V3-0324", name: "DeepSeek V3" },
    { id: "Qwen2.5-72B-Instruct", name: "Qwen2.5 72B" },
  ],
} satisfies RegistryEntry;
