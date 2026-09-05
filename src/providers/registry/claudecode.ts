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
  /**
   * The sign-in itself works and the tokens refresh, but Anthropic serves these
   * subscription tokens to the Claude Code client specifically: a request that
   * does not present itself as Claude Code is refused. Passing that check means
   * impersonating another client to get around an access control, which brouter
   * does not do, so this connection is expected to be rejected at request time.
   * An Anthropic API key on the `anthropic` provider is the supported route.
   */
  note:
    "Sign-in works, but Anthropic only serves Claude Code subscription tokens to the Claude Code client itself, and brouter does not impersonate it — expect requests to be rejected. Use the Anthropic provider with an API key instead.",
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
