import type { RegistryEntry } from "../../types.js";

export default {
  id: "openrouter",
  alias: "or",
  category: "apikey",
  display: {
    name: "OpenRouter",
    icon: "router",
    color: "#F97316",
    website: "https://openrouter.ai",
  },
  apiKeyUrl: "https://openrouter.ai/keys",
  transport: {
    baseUrl: "https://openrouter.ai/api/v1/chat/completions",
    format: "openai",
    headers: {
      "HTTP-Referer": "https://brouter.local",
      "X-Title": "brouter",
    },
    modelsUrl: "https://openrouter.ai/api/v1/models",
  },
  models: [
    { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4 (via OR)" },
    { id: "openai/gpt-4o", name: "GPT-4o (via OR)" },
    { id: "google/gemini-2.0-flash-001", name: "Gemini 2.0 Flash (via OR)" },
    { id: "deepseek/deepseek-chat", name: "DeepSeek Chat (via OR)" },
    { id: "meta-llama/llama-3.3-70b-instruct:free", name: "Llama 3.3 70B Free" },
  ],
} satisfies RegistryEntry;
