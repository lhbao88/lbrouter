import type { RegistryEntry } from "../../types.js";

/**
 * Together AI — inference host for open-weight models (Llama, Qwen, DeepSeek,
 * Mixtral, …). OpenAI-compatible, API-key only.
 */
export default {
  id: "together",
  alias: "together",
  category: "apikey",
  display: {
    name: "Together AI",
    icon: "diversity_3",
    color: "#0F6FFF",
    website: "https://together.ai",
  },
  apiKeyUrl: "https://api.together.ai/settings/api-keys",
  transport: {
    baseUrl: "https://api.together.xyz/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.together.xyz/v1/models",
  },
  models: [
    { id: "meta-llama/Llama-3.3-70B-Instruct-Turbo", name: "Llama 3.3 70B Turbo" },
    { id: "Qwen/Qwen2.5-72B-Instruct-Turbo", name: "Qwen2.5 72B Turbo" },
    { id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3" },
  ],
} satisfies RegistryEntry;
