import type { RegistryEntry } from "../../types.js";

/**
 * NVIDIA NIM (build.nvidia.com) — 100+ frontier open models (DeepSeek, Llama,
 * Qwen, Nemotron, GLM, …) with a genuinely free developer tier. OpenAI-compatible,
 * API-key only: create a key at build.nvidia.com, no card. Ids are `vendor/model`.
 */
export default {
  id: "nvidia",
  alias: "nim",
  category: "apikey",
  display: {
    name: "NVIDIA NIM",
    icon: "developer_board",
    color: "#76B900",
    website: "https://build.nvidia.com",
  },
  apiKeyUrl: "https://build.nvidia.com/settings/api-keys",
  note: "Free developer tier — create a key at build.nvidia.com (no credit card). Hosts 100+ open models under `vendor/model` ids; a scan folds in the full catalogue.",
  transport: {
    baseUrl: "https://integrate.api.nvidia.com/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://integrate.api.nvidia.com/v1/models",
  },
  models: [
    { id: "deepseek-ai/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "meta/llama-3.3-70b-instruct", name: "Llama 3.3 70B" },
    { id: "qwen/qwen2.5-72b-instruct", name: "Qwen2.5 72B" },
  ],
} satisfies RegistryEntry;
