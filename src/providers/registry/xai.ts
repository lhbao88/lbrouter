import type { RegistryEntry } from "../../types.js";

/**
 * xAI (Grok).
 *
 * API key only, deliberately. The Grok CLI does have a browser sign-in, but xAI
 * publishes no client id for it, and an OAuth client cannot be guessed — so the
 * key from the console is the only way in that actually works.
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
  note: "Uses an xAI API key. Grok CLI's account sign-in cannot be offered here — xAI does not publish the OAuth client it uses.",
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
