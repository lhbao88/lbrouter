import type { RegistryEntry } from "../../types.js";

/**
 * Moonshot AI (Kimi) — international platform api.moonshot.ai. OpenAI-compatible,
 * API-key only. Unique value: the Kimi K2 line, strong at long-context and code.
 * Note this is the .ai international host, not the .cn China platform (separate
 * account/bill), same split as [[brouter-account-priority-and-zai|zai vs glm]].
 */
export default {
  id: "moonshot",
  alias: "kimi",
  category: "apikey",
  display: {
    name: "Moonshot (Kimi)",
    icon: "dark_mode",
    color: "#16A34A",
    website: "https://platform.moonshot.ai",
  },
  apiKeyUrl: "https://platform.moonshot.ai/console/api-keys",
  note: "International Moonshot host (api.moonshot.ai). For the China platform use Base URL https://api.moonshot.cn/v1/chat/completions instead — it is a different account and bill.",
  transport: {
    baseUrl: "https://api.moonshot.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.moonshot.ai/v1/models",
  },
  models: [
    { id: "kimi-k2-0711-preview", name: "Kimi K2" },
    { id: "kimi-k2-turbo-preview", name: "Kimi K2 Turbo" },
    { id: "moonshot-v1-128k", name: "Moonshot v1 128k" },
  ],
} satisfies RegistryEntry;
