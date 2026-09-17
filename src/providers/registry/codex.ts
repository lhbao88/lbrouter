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
  /**
   * The ChatGPT-plan login, and what it costs to use outside the CLI.
   *
   * Codex's terms are the clearest of these cases in one respect: the plan is
   * sold as access through Codex, and the backend enforces that by serving only
   * the ids Codex itself offers and only to a client that says it is Codex.
   */
  tosWarning:
    "brouter signs in with the Codex CLI's OAuth client and sends its headers (originator: codex_cli_rs) so the ChatGPT plan's quota is served. Using a ChatGPT plan from a client other than Codex may breach OpenAI's terms, and the account can be limited or the client blocked without notice. Prefer the 'openai' provider with an API key if you want no such risk.",
  transport: {
    baseUrl: "https://chatgpt.com/backend-api/codex/responses",
    format: "openai-responses",
    /**
     * The catalogue, which is a sibling of the responses path rather than a
     * `/models` collection under it. It is gated on a `client_version` query
     * parameter the executor supplies — see `fetchModels`, which reads it, because
     * the entries are keyed `slug` and the generic GET scan cannot.
     */
    modelsUrl: "https://chatgpt.com/backend-api/codex/models",
    headers: {
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
      // The backend answers in SSE and nothing else; it also wants to be told
      // that is acceptable.
      Accept: "text/event-stream",
    },
    // This endpoint rejects stream:false. The router asks for a stream either
    // way and reassembles it when the client wanted one object.
    forceStream: true,
    executor: "codex",
  },
  oauth: {
    publicDeployment: "device",
    /**
     * The browser PKCE grant, answered on a loopback port brouter borrows.
     *
     * This client's redirect allow-list holds exactly one URI —
     * http://localhost:1455/auth/callback, the port the Codex CLI itself listens
     * on — and nothing else can be registered, so an authorize request carrying
     * brouter's own callback comes straight back as `invalid_authorize_request`.
     * Rather than give up on the flow, brouter listens on that exact URI for the
     * length of the login and shuts the listener down again; see
     * `src/oauth/loopback.ts`.
     *
     * The one thing this needs that the ordinary flow does not is a browser on
     * the same machine, since the redirect goes to *this* host's loopback. When
     * that does not hold — or the real CLI is mid-login and already holds the
     * port — the `fallback` below takes over.
     */
    flow: "pkce",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    scopes: ["openid", "email", "profile", "offline_access"],
    codeChallengeMethod: "S256",
    loopbackRedirect: { port: 1455, path: "/auth/callback", host: "localhost" },
    extraAuthParams: {
      /**
       * All three are what the CLI sends, and the last two are not decoration:
       * without `id_token_add_organizations` the id_token carries no
       * chatgpt_account_id, which the Codex backend requires on every request
       * (see executors/codex.ts), and the simplified flow is what skips the
       * API-key-vs-subscription chooser that a router cannot answer.
       */
      prompt: "login",
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
    },
    /**
     * When the loopback cannot be used, OpenAI's account device flow can.
     *
     * It needs no redirect brouter has to host: the code is approved in a browser
     * anywhere and exchanged against OpenAI's own deviceauth/callback. The catch
     * is on the account rather than the machine — device authorization is off by
     * default and has to be enabled in ChatGPT's security settings, which is why
     * it is second choice and not first. See openaiDevice.ts.
     */
    fallback: {
      flow: "device",
      deviceProtocol: "openai",
      deviceCodeUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
      tokenUrl: "https://auth.openai.com/oauth/token",
      clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
      scopes: ["openid", "email", "profile", "offline_access"],
      codeChallengeMethod: "S256",
    },
  },
  /**
   * The Codex catalogue, which shares no ids with OpenAI's public API.
   *
   * Deliberately not `gpt-5` / `gpt-5-codex` / `codex-mini-latest`: a ChatGPT
   * account answers `400 The '<id>' model is not supported when using Codex with a
   * ChatGPT account` for every one of them, so a connection curated that way fails
   * its own test and every request after it. These are the slugs the backend
   * itself serves, in its own priority order, and a scan replaces them with
   * whatever this particular account is entitled to.
   *
   * `gpt-reserve` and `codex-auto-review` are in the catalogue but marked
   * `visibility: "hide"` — a reserve model and the automatic review model, neither
   * of which belongs at the top of a picker — so they are listed and left off, the
   * same treatment `fetchModels` gives them on a scan.
   */
  models: [
    { id: "gpt-5.6-terra", name: "GPT-5.6-Terra" },
    { id: "gpt-5.6-luna", name: "GPT-5.6-Luna" },
    { id: "gpt-5.5", name: "GPT-5.5" },
    { id: "gpt-5.4-mini", name: "GPT-5.4-Mini" },
    { id: "gpt-reserve", name: "GPT-Reserve", enabled: false },
    { id: "codex-auto-review", name: "Codex Auto Review", enabled: false },
  ],
} satisfies RegistryEntry;
