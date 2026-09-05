import type { RegistryEntry } from "../../types.js";

export default {
  id: "deepseek",
  alias: "ds",
  category: "apikey",
  display: {
    name: "DeepSeek",
    icon: "psychology",
    color: "#0066FF",
    website: "https://platform.deepseek.com",
  },
  apiKeyUrl: "https://platform.deepseek.com/api_keys",
  transport: {
    baseUrl: "https://api.deepseek.com/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.deepseek.com/v1/models",
  },
  models: [
    { id: "deepseek-chat", name: "DeepSeek Chat" },
    { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
  ],
} satisfies RegistryEntry;
