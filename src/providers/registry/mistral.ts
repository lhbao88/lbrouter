import type { RegistryEntry } from "../../types.js";

/**
 * Mistral AI — the French frontier vendor. OpenAI-compatible, API-key only
 * (create one in the console; the key is the account, no OAuth to drive).
 * Unique value here: the Mistral Large / Small line and Codestral for code.
 */
export default {
  id: "mistral",
  alias: "mistral",
  category: "apikey",
  display: {
    name: "Mistral AI",
    icon: "air",
    color: "#FF7000",
    website: "https://mistral.ai",
  },
  apiKeyUrl: "https://console.mistral.ai/api-keys",
  transport: {
    baseUrl: "https://api.mistral.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.mistral.ai/v1/models",
  },
  models: [
    { id: "mistral-large-latest", name: "Mistral Large" },
    { id: "mistral-small-latest", name: "Mistral Small" },
    { id: "codestral-latest", name: "Codestral" },
  ],
} satisfies RegistryEntry;
