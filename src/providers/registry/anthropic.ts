import type { RegistryEntry } from "../../types.js";

export default {
  id: "anthropic",
  alias: "ant",
  category: "apikey",
  display: {
    name: "Anthropic",
    icon: "smart_toy",
    color: "#D97757",
    website: "https://console.anthropic.com",
  },
  apiKeyUrl: "https://console.anthropic.com/settings/keys",
  transport: {
    baseUrl: "https://api.anthropic.com/v1/messages",
    format: "claude",
    headers: {
      "anthropic-version": "2023-06-01",
    },
    auth: {
      header: "x-api-key",
      scheme: "raw",
    },
    modelsUrl: "https://api.anthropic.com/v1/models",
  },
  models: [
    { id: "claude-opus-4-20250514", name: "Claude Opus 4" },
    { id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4" },
    { id: "claude-3-7-sonnet-20250219", name: "Claude 3.7 Sonnet" },
    { id: "claude-3-5-sonnet-20241022", name: "Claude 3.5 Sonnet" },
    { id: "claude-3-5-haiku-20241022", name: "Claude 3.5 Haiku" },
  ],
} satisfies RegistryEntry;
