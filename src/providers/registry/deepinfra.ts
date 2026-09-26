import type { RegistryEntry } from "../../types.js";

/**
 * DeepInfra — inference host for open-weight models at low cost, with a small
 * signup credit. OpenAI-compatible, API-key only. Working /models; ids are
 * `vendor/Model` pathed. A scan folds in the full catalogue.
 */
export default {
  id: "deepinfra",
  alias: "di",
  category: "apikey",
  display: {
    name: "DeepInfra",
    icon: "dns",
    color: "#4F46E5",
    website: "https://deepinfra.com",
  },
  apiKeyUrl: "https://deepinfra.com/dash/api_keys",
  note: "Gives a small signup credit. Aggregator over open-weight models; a scan folds in the full catalogue.",
  transport: {
    baseUrl: "https://api.deepinfra.com/v1/openai/chat/completions",
    format: "openai",
    modelsUrl: "https://api.deepinfra.com/v1/openai/models",
  },
  models: [
    { id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3" },
    { id: "meta-llama/Llama-3.3-70B-Instruct", name: "Llama 3.3 70B" },
    { id: "Qwen/Qwen2.5-72B-Instruct", name: "Qwen2.5 72B" },
  ],
} satisfies RegistryEntry;
