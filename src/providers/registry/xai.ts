import type { RegistryEntry } from "../../types.js";

/**
 * xAI (Grok) — pay-per-token API keys from the console.
 *
 * The sibling entry `grokcli` signs in to a Grok account instead and bills
 * against its subscription. Both reach the same models; they differ in who pays
 * and which host serves them.
 */
export default {
  id: "xai",
  alias: "grok",
  category: "apikey",
  display: {
    name: "xAI Grok",
    icon: "x",
    color: "#000000",
    website: "https://x.ai",
  },
  apiKeyUrl: "https://console.x.ai",
  note: "Uses an xAI API key, billed per token. To use a Grok subscription instead, add a “Grok Build” connection and sign in with the account.",
  transport: {
    baseUrl: "https://api.x.ai/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.x.ai/v1/models",
  },
  models: [
    { id: "grok-4", name: "Grok 4" },
    { id: "grok-4-fast-reasoning", name: "Grok 4 Fast (reasoning)" },
    { id: "grok-4-fast-non-reasoning", name: "Grok 4 Fast" },
    { id: "grok-3", name: "Grok 3" },
    { id: "grok-3-mini", name: "Grok 3 Mini" },
    { id: "grok-code-fast-1", name: "Grok Code Fast 1" },
  ],
} satisfies RegistryEntry;
