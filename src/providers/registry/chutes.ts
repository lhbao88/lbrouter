import type { RegistryEntry } from "../../types.js";

/**
 * Chutes — decentralized (Bittensor) inference host fronting many open models,
 * with a free/low-cost tier. OpenAI-compatible, API-key only. Working /models at
 * llm.chutes.ai; ids are `vendor/Model`. A scan folds in the full catalogue.
 */
export default {
  id: "chutes",
  alias: "chutes",
  category: "apikey",
  display: {
    name: "Chutes",
    icon: "parachute",
    color: "#0EA5E9",
    website: "https://chutes.ai",
  },
  apiKeyUrl: "https://chutes.ai/app/api",
  note: "Decentralized inference with a free/low-cost tier. Model ids are `vendor/Model`; a scan folds in the full catalogue.",
  transport: {
    baseUrl: "https://llm.chutes.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://llm.chutes.ai/v1/models",
  },
  models: [
    { id: "deepseek-ai/DeepSeek-V3-0324", name: "DeepSeek V3" },
    { id: "Qwen/Qwen2.5-72B-Instruct", name: "Qwen2.5 72B" },
    { id: "chutesai/Llama-4-Scout-17B-16E-Instruct", name: "Llama 4 Scout" },
  ],
} satisfies RegistryEntry;
