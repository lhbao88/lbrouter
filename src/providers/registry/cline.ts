import type { RegistryEntry } from "../../types.js";

/**
 * Cline — the hosted model aggregator behind the Cline coding agent (cline.bot).
 *
 * Like OpenRouter, it fronts many vendors (Anthropic, OpenAI, Google, xAI,
 * DeepSeek, Qwen, …) behind a single OpenAI-compatible base and `provider/model`
 * ids, billed from one wallet of credits.
 *
 * Auth here is an API key: the Cline extension itself signs in with an OAuth
 * "usage-billing" flow (Google/GitHub/email at app.cline.bot), but that flow
 * simply provisions the same account whose credits an API key then draws on.
 * brouter uses the key directly — like [[zai]] — since it is the account: create
 * one at app.cline.bot (Settings > API Keys) and paste it. There is no browser
 * grant a router could drive on the user's behalf, so we do not model the OAuth.
 *
 * The OpenAI-compatible `/models` listing works, so a connection scan folds in
 * whatever the account is served; the curated list below only seeds safe leads.
 */
export default {
  id: "cline",
  alias: "cline",
  category: "apikey",
  display: {
    name: "Cline",
    icon: "hub",
    color: "#8B5CF6",
    website: "https://cline.bot",
  },
  apiKeyUrl: "https://app.cline.bot/",
  note: "Uses a Cline API key. Create one at app.cline.bot (Settings > API Keys) and paste it above — the key draws on your Cline credit wallet. The Cline app signs in with an OAuth flow, but that only provisions the same account the key bills against, so there is no separate browser sign-in to drive here. Cline is an aggregator: model ids are in `vendor/model` form (e.g. anthropic/claude-sonnet-5), and a connection scan will fold in whatever your account is served.",
  transport: {
    baseUrl: "https://api.cline.bot/api/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.cline.bot/api/v1/models",
  },
  /**
   * A handful of safe, recognizable leads spanning the vendors Cline fronts. The
   * scan replaces this with the account's real catalogue; these just have to be
   * ids the wallet can certainly reach so an initial test succeeds.
   */
  models: [
    { id: "anthropic/claude-sonnet-5", name: "Claude Sonnet 5 (via Cline)" },
    { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5 (via Cline)" },
    { id: "openai/gpt-5.6-terra", name: "GPT-5.6 Terra (via Cline)" },
    { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash (via Cline)" },
    { id: "x-ai/grok-4.7", name: "Grok 4.7 (via Cline)" },
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash (via Cline)" },
  ],
} satisfies RegistryEntry;
