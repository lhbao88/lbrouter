import type { RegistryEntry } from "../../types.js";

export default {
  id: "codex",
  alias: "cdx",
  category: "oauth",
  display: {
    name: "OpenAI Codex",
    icon: "terminal",
    color: "#000000",
    website: "https://openai.com/codex",
  },
  transport: {
    baseUrl: "https://chatgpt.com/backend-api/codex/responses",
    format: "openai-responses",
    headers: {
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
    },
  },
  oauth: {
    flow: "pkce",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    scopes: ["openid", "profile", "email", "offline_access"],
    codeChallengeMethod: "S256",
  },
  models: [
    { id: "gpt-5-codex", name: "GPT-5 Codex" },
    { id: "gpt-5", name: "GPT-5" },
    { id: "codex-mini-latest", name: "Codex Mini" },
  ],
} satisfies RegistryEntry;
