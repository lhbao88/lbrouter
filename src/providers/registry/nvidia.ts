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
  /**
   * Led by ids verified to answer `401` (live and key-gated) at time of writing.
   *
   * NVIDIA retires models on a dated schedule and answers a retired one with
   * `410 Gone` and a message naming its end-of-life date — not a 404, which is
   * why `meta/llama-3.3-70b-instruct` and `qwen/qwen2.5-72b-instruct` (both gone)
   * are no longer listed. A scan replaces this with the live catalogue anyway;
   * these are only what an unscanned connection tests against.
   */
  models: [
    { id: "deepseek-ai/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "nvidia/llama-3.1-nemotron-70b-instruct", name: "Llama 3.1 Nemotron 70B" },
    { id: "mistralai/mistral-large-2-instruct", name: "Mistral Large 2" },
  ],
} satisfies RegistryEntry;
