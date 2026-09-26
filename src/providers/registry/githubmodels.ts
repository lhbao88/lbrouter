import type { RegistryEntry } from "../../types.js";

/**
 * GitHub Models — free access to frontier models (OpenAI, DeepSeek, Llama,
 * Mistral, Grok, …) for anyone with a GitHub account. The "API key" is a GitHub
 * personal-access token (github.com/settings/tokens, no scopes needed for the
 * free tier). OpenAI-compatible at models.github.ai/inference; ids are
 * `publisher/model`. Rate-limited rather than credit-metered.
 */
export default {
  id: "githubmodels",
  alias: "ghm",
  category: "apikey",
  display: {
    name: "GitHub Models",
    icon: "code",
    color: "#24292F",
    website: "https://github.com/marketplace/models",
  },
  apiKeyUrl: "https://github.com/settings/tokens",
  note: "Free with any GitHub account — the API key is a GitHub personal-access token (github.com/settings/tokens; a fine-grained token with no extra permissions works). Rate-limited, not credit-metered. Model ids are `publisher/model` (e.g. openai/gpt-4o-mini).",
  transport: {
    baseUrl: "https://models.github.ai/inference/chat/completions",
    format: "openai",
    modelsUrl: "https://models.github.ai/catalog/models",
  },
  models: [
    { id: "openai/gpt-4o-mini", name: "GPT-4o mini" },
    { id: "openai/gpt-4o", name: "GPT-4o" },
    { id: "deepseek/DeepSeek-V3-0324", name: "DeepSeek V3" },
    { id: "meta/Llama-3.3-70B-Instruct", name: "Llama 3.3 70B" },
  ],
} satisfies RegistryEntry;
