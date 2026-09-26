import type { RegistryEntry } from "../../types.js";

/**
 * Fireworks AI — fast inference host for open-weight models. OpenAI-compatible,
 * API-key only. Ids are pathed under `accounts/fireworks/models/…`.
 */
export default {
  id: "fireworks",
  alias: "fw",
  category: "apikey",
  display: {
    name: "Fireworks AI",
    icon: "local_fire_department",
    color: "#7C3AED",
    website: "https://fireworks.ai",
  },
  apiKeyUrl: "https://fireworks.ai/account/api-keys",
  transport: {
    baseUrl: "https://api.fireworks.ai/inference/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.fireworks.ai/inference/v1/models",
  },
  models: [
    { id: "accounts/fireworks/models/llama-v3p3-70b-instruct", name: "Llama 3.3 70B" },
    { id: "accounts/fireworks/models/qwen2p5-72b-instruct", name: "Qwen2.5 72B" },
    { id: "accounts/fireworks/models/deepseek-v3", name: "DeepSeek V3" },
  ],
} satisfies RegistryEntry;
