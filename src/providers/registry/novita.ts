import type { RegistryEntry } from "../../types.js";

/**
 * Novita AI — aggregator/inference host fronting many open models (Llama, Qwen,
 * DeepSeek, GLM, …) plus a $ signup credit. OpenAI-compatible, API-key only.
 * Working /models, so a scan folds in the account's full catalogue.
 */
export default {
  id: "novita",
  alias: "novita",
  category: "apikey",
  display: {
    name: "Novita AI",
    icon: "auto_awesome",
    color: "#22C55E",
    website: "https://novita.ai",
  },
  apiKeyUrl: "https://novita.ai/settings/key-management",
  note: "Gives a small signup credit (no card). Aggregator over many open models; a scan folds in the full catalogue.",
  transport: {
    baseUrl: "https://api.novita.ai/v3/openai/chat/completions",
    format: "openai",
    modelsUrl: "https://api.novita.ai/v3/openai/models",
  },
  models: [
    { id: "deepseek/deepseek-v3-0324", name: "DeepSeek V3" },
    { id: "meta-llama/llama-3.3-70b-instruct", name: "Llama 3.3 70B" },
    { id: "qwen/qwen2.5-72b-instruct", name: "Qwen2.5 72B" },
  ],
} satisfies RegistryEntry;
