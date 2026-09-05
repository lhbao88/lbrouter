import type { RegistryEntry } from "../../types.js";

export default {
  id: "openai",
  alias: "oai",
  category: "apikey",
  display: {
    name: "OpenAI",
    icon: "smart_toy",
    color: "#10A37F",
    website: "https://platform.openai.com",
  },
  apiKeyUrl: "https://platform.openai.com/api-keys",
  transport: {
    baseUrl: "https://api.openai.com/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.openai.com/v1/models",
  },
  models: [
    { id: "gpt-4o", name: "GPT-4o" },
    { id: "gpt-4o-mini", name: "GPT-4o Mini" },
    { id: "gpt-4.1", name: "GPT-4.1" },
    { id: "gpt-4.1-mini", name: "GPT-4.1 Mini" },
    { id: "o3-mini", name: "o3 Mini" },
    { id: "gpt-4-turbo", name: "GPT-4 Turbo" },
    { id: "gpt-3.5-turbo", name: "GPT-3.5 Turbo" },
  ],
} satisfies RegistryEntry;
