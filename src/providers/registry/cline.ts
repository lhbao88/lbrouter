import type { RegistryEntry } from "../../types.js";

/**
 * Cline — the hosted model aggregator behind the Cline coding agent (cline.bot).
 *
 * Like OpenRouter, it fronts many vendors (Anthropic, OpenAI, Google, xAI,
 * DeepSeek, Qwen, …) behind a single OpenAI-compatible base and `provider/model`
 * ids, billed from one wallet of credits.
 *
 * Two ways in, and both draw on the same account:
 *
 *  - **Sign in** with the Cline account. The grant is WorkOS's device flow under
 *    Cline's own client, which means the token it returns is WorkOS's and still
 *    has to be traded at Cline's `/auth/register` for the account's pair — see
 *    `postExchange` and `src/oauth/cline.ts`. Refresh is Cline's own endpoint for
 *    the same reason.
 *  - **An API key** from app.cline.bot (Settings > API Keys), which is the
 *    account too, for someone who would rather not sign in.
 *
 * Either way the gateway files a request under a client, and the executor sends
 * Cline's own CLI identity so the account's models are served. A scan folds in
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
  note: "Sign in with your Cline account, or paste an API key from app.cline.bot (Settings > API Keys) — both draw on the same credit wallet. Cline is an aggregator: model ids are in `vendor/model` form (e.g. anthropic/claude-sonnet-5), and a connection scan folds in whatever your account is served.",
  tosWarning:
    "Signing in presents Cline's own CLI identity (its User-Agent and client headers) so the account's models are served. Using the account from outside its own app may breach Cline's terms, and access can be cut off without notice. An API key carries the same risk to the same account.",
  transport: {
    baseUrl: "https://api.cline.bot/api/v1/chat/completions",
    format: "openai",
    modelsUrl: "https://api.cline.bot/api/v1/models",
    executor: "cline",
  },
  oauth: {
    flow: "device",
    clientId: "client_01K3A541FN8TA3EPPHTD2325AR",
    deviceCodeUrl: "https://api.workos.com/user_management/authorize/device",
    tokenUrl: "https://api.workos.com/user_management/authenticate",
    scopes: [],
    /**
     * The device grant hands back a WorkOS token, which Cline's gateway does not
     * accept; the trade at Cline's own API is what makes the connection usable.
     */
    postExchange: "cline",
    // Cline's tokens are short-lived and it rotates the refresh token, so it is
    // refreshed a little early rather than at the last moment.
    refreshLeadMs: 5 * 60 * 1000,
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
