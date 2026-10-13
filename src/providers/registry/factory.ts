import type { RegistryEntry } from "../../types.js";

/**
 * Factory (Droid) — Factory AI's coding agent, signed in with a Factory account.
 *
 * The grant is WorkOS's device flow under droid's own client, and unlike Cline
 * the token it returns *is* the credential: Factory's API takes it directly, so
 * there is no second exchange. A refresh goes back through the same WorkOS
 * endpoint with the refresh token, which the base refresh already does.
 *
 * An account's requests are served from its organisation's region — EU
 * organisations from `api.eu.factory.ai`, the rest from `api.factory.ai` — and
 * every request carries the active organisation. brouter defaults to the global
 * host; an EU account sets its Base URL to the EU one (the executor adds the
 * organisation header either way).
 */
export default {
  id: "factory",
  alias: "factory",
  category: "oauth",
  display: {
    name: "Factory (Droid)",
    icon: "precision_manufacturing",
    color: "#111827",
    website: "https://factory.ai",
  },
  note: "Signs in with your Factory (Droid) account. EU organisations are served from a different host — if your account is EU, set this connection's Base URL to https://api.eu.factory.ai/api/llm/a/v1/messages.",
  tosWarning:
    "brouter signs in through droid's own WorkOS client and presents that CLI's identity so the subscription is served. Using a subscription from outside its own app may breach Factory's terms, and access can be cut off without notice.",
  transport: {
    /**
     * Factory's Anthropic-shaped surface, `/api/llm/a/v1` — the same one droid
     * uses for its Claude-family models. An OpenAI-shaped surface exists at
     * `/api/llm/o/v1`; a client that wants that can add an Anthropic-compatible
     * connection pointed at it instead.
     */
    baseUrl: "https://api.factory.ai/api/llm/a/v1/messages",
    format: "claude",
    executor: "factory",
  },
  oauth: {
    flow: "device",
    clientId: "client_01HNM792M5G5G1A2THWPXKFMXB",
    deviceCodeUrl: "https://api.workos.com/user_management/authorize/device",
    tokenUrl: "https://api.workos.com/user_management/authenticate",
    scopes: [],
    /**
     * A WorkOS token may name no organisation, and Factory serves nothing to an
     * account in none — the model call is refused "User not affiliated with an
     * organization". The exchange resolves (and if need be joins) the
     * organisation, and the executor sends it on every request.
     */
    postExchange: "factory",
  },
  /**
   * droid's Claude-family catalogue, as its client offers it.
   *
   * Factory publishes no model listing — `GET /api/cli/models` is not a route,
   * and droid's own picker is a table compiled into the client — so there is
   * nothing to scan and no `modelsUrl` here. A model the account is not
   * entitled to is refused per request rather than filtered out here.
   */
  models: [
    { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { id: "claude-haiku-4-6", name: "Claude Haiku 4.6" },
  ],
} satisfies RegistryEntry;
