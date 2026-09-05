import type { RegistryEntry } from "../../types.js";

export default {
  id: "claudecode",
  alias: "ccd",
  category: "oauth",
  display: {
    name: "Claude Code",
    icon: "code",
    color: "#D97757",
    website: "https://claude.ai/code",
  },
  transport: {
    baseUrl: "https://api.anthropic.com/v1/messages",
    format: "claude",
    headers: {
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
    },
  },
  oauth: {
    flow: "pkce",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://console.anthropic.com/v1/oauth/token",
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    scopes: ["org:create_api_key", "user:profile", "user:inference"],
    codeChallengeMethod: "S256",
  },
  models: [
    { id: "claude-opus-4-20250514", name: "Claude Opus 4" },
    { id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4" },
    { id: "claude-3-7-sonnet-20250219", name: "Claude 3.7 Sonnet" },
    { id: "claude-3-5-haiku-20241022", name: "Claude 3.5 Haiku" },
  ],
} satisfies RegistryEntry;
