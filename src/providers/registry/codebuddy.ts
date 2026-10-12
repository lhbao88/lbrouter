import type { RegistryEntry } from "../../types.js";

/**
 * CodeBuddy — Tencent Cloud's AI coding CLI/IDE, signed in with its own account.
 *
 * The sign-in is not PKCE and not a device grant, which is why brouter grew a
 * third flow for it (`external-link`; see `src/oauth/externalLink.ts`): the
 * backend mints a consent URL and a `state`, the user approves in a browser, and
 * the router polls the token endpoint by that state. No redirect comes back to
 * brouter, so this login works the same on localhost and behind a public domain.
 *
 * The endpoints below were read from the `@tencent-ai/codebuddy-code` package's
 * `product.json` (the file the CLI itself is configured from) and each verified
 * live: `POST …/v2/plugin/auth/state?platform=CLI` answers 200 with a real
 * `authUrl`, and `POST …/v2/chat/completions` answers `401 Authorization
 * Required` without a token — a route that exists rather than a 404.
 *
 * The transport host is the international one. Tencent also runs a China
 * backend (`www.workbuddy.cn`, `copilot.tencent.com`) behind the same protocol
 * with a different account and bill; switching to it is a Base URL change plus
 * the matching auth hosts, which are pinned in this entry rather than per
 * connection — see `note`.
 */
export default {
  id: "codebuddy",
  alias: "cbc",
  category: "oauth",
  display: {
    name: "CodeBuddy",
    icon: "terminal",
    color: "#0052D9",
    website: "https://www.codebuddy.ai",
  },
  /**
   * The region split is the one operational thing a user has to know, since the
   * auth URLs travel with the registry entry and not with the connection.
   */
  note: "Signs in with your CodeBuddy (Tencent Cloud) account. This entry uses the international backend (www.codebuddy.ai); the China backend is a different account and bill — for it, switch this connection's Base URL to https://www.workbuddy.cn/v2/chat/completions and the auth endpoints accordingly.",
  /**
   * Signing in here means presenting the CodeBuddy CLI's identity so the
   * account's own subscription quota is served. Same trade as the other CLI
   * logins, stated the same way.
   */
  tosWarning:
    "brouter signs in through CodeBuddy's own CLI login flow and presents that client's identity (platform marker, domain header) so the account quota is served. Using a subscription from outside its own app may breach Tencent's terms, and access can be cut off without notice.",
  transport: {
    /**
     * `/v2/chat/completions`, an OpenAI-compatible path — the same shape the CLI
     * itself posts to. The `/v1/chat/completions` the public OpenAI spec would
     * suggest answers 404 on this host.
     */
    baseUrl: "https://www.codebuddy.ai/v2/chat/completions",
    format: "openai",
    /**
     * The catalog lives behind `GET /v3/config`, which needs a token and answers
     * a `{ models: [...] }` shape the generic list parser does not read, so a
     * scan falls back to the curated list below until the executor's own
     * `fetchModels` is written for it.
     */
    modelsUrl: "https://www.codebuddy.ai/v3/config",
    /**
     * `X-Domain` names the tenant the request belongs to; the `User-Agent` and
     * the `X-IDE-*` / `X-Agent-*` group are added by the executor, which owns the
     * client-version constant they share.
     */
    headers: {
      "X-Domain": "www.codebuddy.ai",
    },
    /**
     * Streamed only: a non-streaming chat is refused outright with `code 11101`,
     * "Non-stream chat request is currently not supported". The router asks for a
     * stream regardless of what the client wanted and reassembles it when the
     * client wanted one object.
     */
    forceStream: true,
    executor: "codebuddy",
  },
  oauth: {
    flow: "external-link",
    /**
     * No OAuth client id is involved: the login is the provider's own
     * external-link handshake, keyed on a server-minted `state`. The field is
     * required by the type and never read by this flow.
     */
    clientId: "codebuddy-cli",
    tokenUrl: "https://www.codebuddy.ai/v2/plugin/auth/token",
    stateUrl: "https://www.codebuddy.ai/v2/plugin/auth/state",
    tokenPollUrl: "https://www.codebuddy.ai/v2/plugin/auth/token",
    refreshUrl: "https://www.codebuddy.ai/v2/plugin/auth/token/refresh",
    // Names the account once the token lands, which is where the uid and
    // enterprise the request headers need come from.
    accountUrl: "https://www.codebuddy.ai/v2/plugin/login/account",
    platform: "CLI",
    /**
     * The sign-in page is opened with the client version and a per-attempt
     * session id; `{session}` is replaced with a fresh random id each login.
     */
    consentParams: { version: "2.0.0", loginSessionId: "{session}" },
    scopes: [],
    staticHeaders: {
      "X-Domain": "www.codebuddy.ai",
    },
  },
  /**
   * A fallback catalogue for a connection that has not been scanned.
   *
   * Ids taken from the CLI's own `product.json`. Several are aliases the service
   * maps server-side (`default-model`, `primary-model`, …) and are deliberately
   * not offered here: they carry no vendor identity and would be confusing in a
   * picker. These are the concrete, vendor-named ones, led by the cheapest and
   * most widely available so an unscanned connection's test speaks for something
   * that will actually answer.
   */
  models: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "kimi-k2.8-preview", name: "Kimi K2.8 Preview" },
    { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
    { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    { id: "gpt-5.5", name: "GPT-5.5" },
    { id: "hy3", name: "Hunyuan 3" },
  ],
} satisfies RegistryEntry;
