import type { RegistryEntry } from "../../types.js";

/**
 * The `grok` CLI version brouter claims to be.
 *
 * One constant because it appears twice — `x-grok-client-version` and the
 * `xai-grok-workspace/<version>` User-Agent — and the proxy compares them
 * against the same floor. Two literals that had to be bumped in step is exactly
 * the drift that produced the `HTTP 426` this fixes.
 *
 * Overridable so a floor that rises again can be dealt with by an operator on a
 * running deployment, without waiting for a release: the proxy names the floor
 * in its own error, so the correct value is always readable from the failure.
 */
const GROK_CLI_VERSION = process.env.BROUTER_GROK_CLI_VERSION?.trim() || "1.0.13";

/**
 * Grok Build — xAI's coding CLI, signed in with a Grok account.
 *
 * The sibling `xai` entry is the pay-per-token API. This one uses the quota that
 * comes with a Grok subscription, which is a different host as well as a
 * different bill: OAuth traffic goes to cli-chat-proxy.grok.com, and api.x.ai
 * will not accept these tokens.
 *
 * The sign-in is a plain RFC 8628 device grant against xAI's own issuer, with the
 * endpoints taken from https://auth.x.ai/.well-known/openid-configuration. The
 * client is public — a device-grant client holds no secret, since the user
 * approving the code in the browser is what authorises it.
 */
export default {
  id: "grokcli",
  alias: "grokcli",
  category: "oauth",
  display: {
    name: "Grok Build",
    icon: "x",
    color: "#1D9BF0",
    website: "https://x.ai",
  },
  note: "Signs in with your Grok account and uses its subscription quota instead of a pay-per-token API key. Approve the code in a browser — it does not have to be on this machine.",
  /**
   * The same trade as the other CLI logins, stated the same way.
   *
   * This one is arguably the mildest of them — xAI publishes the client for its
   * own CLI, and the quota is the account's own — but the request still claims
   * to be `grok-shell`, so the user is owed the same warning rather than a
   * judgement call made on their behalf.
   */
  tosWarning:
    "brouter signs in with the Grok CLI's OAuth client and identifies itself as that CLI (User-Agent, client-version and client-identifier headers) so the subscription quota is served. A subscription used outside its own app may breach xAI's terms, and access can be cut off without notice. Prefer the 'xai' provider with an API key if that matters to you.",
  transport: {
    /**
     * The Responses API, not chat completions.
     *
     * cli-chat-proxy serves `/v1/responses` and that is the only path the
     * subscription quota is honoured on. `/v1/chat/completions` also exists and
     * also authenticates, which is what makes this worth spelling out: a request
     * there comes back as "You have run out of credits or need a Grok
     * subscription" on an account whose subscription is perfectly current,
     * because that path bills against console credits the account has none of.
     */
    baseUrl: "https://cli-chat-proxy.grok.com/v1/responses",
    format: "openai-responses",
    modelsUrl: "https://cli-chat-proxy.grok.com/v1/models",
    /**
     * cli-chat-proxy gates on a client-version header and answers a bare request
     * with "Your Grok CLI version (none) is outdated" — the account token is
     * fine, the proxy just will not talk to a client it cannot identify. These
     * are the headers the real `grok` CLI (grok-shell) sends.
     *
     * The floor moves, and it moves without warning. It last read 0.1.202, and
     * 0.2.120 answered that for a while, but the proxy now refuses anything below
     * 1.0.13 and answers every request with `HTTP 426` and "Your Grok CLI version
     * (0.2.120) is outdated" — naming the version we sent, so the account and the
     * token are plainly not the problem. The number has to clear the floor and has
     * to *look* like a version the proxy knows, so it is bumped forward as the CLI
     * ships rather than pinned to whatever the last working value was. The two
     * header places and the two version strings move together.
     */
    headers: {
      "X-XAI-Token-Auth": "xai-grok-cli",
      "x-grok-client-version": GROK_CLI_VERSION,
      "x-grok-client-identifier": "grok-shell",
      "x-authenticateresponse": "authenticate-response",
      "User-Agent": `xai-grok-workspace/${GROK_CLI_VERSION}`,
      Connection: "Keep-Alive",
    },
    // Like the ChatGPT backend, this endpoint answers in SSE whatever `stream`
    // says. The router asks for a stream either way and reassembles it when the
    // client wanted one object.
    forceStream: true,
    /**
     * What stops a routed chat request coming back as one short sentence.
     *
     * This proxy is the coding agent's backend, and when the request says
     * nothing about reasoning it applies its own default — which the account's
     * catalogue reports as `reasoning_effort: "high"`, the *second heaviest* of
     * the levels it lists (`xhigh` is above it). A routed chat request never
     * sends `reasoning`, so every one of them left the model reasoning at
     * `high`: the generation budget went on hidden thinking and the caller got
     * the one or two visible lines left over. It reads as the model being
     * terse; it is really the model being told to think hard about a question
     * nobody asked it to think about.
     *
     * `low` rather than nothing at all, because "nothing" is exactly the
     * problem. A caller that sends its own `reasoning_effort` still wins — this
     * only fills the silence.
     */
    defaultReasoningEffort: "low",
    executor: "grokcli",
  },
  oauth: {
    flow: "device",
    deviceCodeUrl: "https://auth.x.ai/oauth2/device/code",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
    // `offline_access` is what makes xAI return a refresh token; without it the
    // connection dies silently when the first access token expires.
    scopes: [
      "openid",
      "profile",
      "email",
      "offline_access",
      "grok-cli:access",
      "api:access",
    ],
  },
  /**
   * The catalogue the CLI is served, which is not the console's.
   *
   * Deliberately not `grok-4` / `grok-4-fast-*` / `grok-code-fast-1`: those are
   * console model ids, the CLI proxy answers `404 not-found` for them, and a
   * connection curated that way fails every request until someone thinks to
   * rescan.
   *
   * Order matters as much as membership, because the connection test speaks for
   * whatever is first. `grok-4.6` leads because it is the one id the proxy's own
   * `GET /v1/models` advertises, so it is the safest thing to test any account
   * with; the two below it are verified to serve on a subscription without being
   * advertised.
   *
   * The rest are listed and left off. They exist and the proxy routes them, but
   * they are not covered by every subscription tier — an id the plan does not
   * cover falls through to console billing and comes back `402
   * personal-team-blocked:spending-limit`, which reads as an empty wallet rather
   * than as the wrong model. Off means the balancer will not route to one and the
   * test will not speak for one; a Build-tier account can switch `grok-build-0.1`
   * on, and a scan preserves whichever way they were set.
   */
  models: [
    { id: "grok-4.6", name: "Grok 4.6" },
    { id: "grok-4.5", name: "Grok 4.5" },
    { id: "grok-composer-2.5-fast", name: "Grok Composer 2.5 Fast" },
    { id: "grok-build-0.1", name: "Grok Build 0.1", enabled: false },
    { id: "grok-4.3", name: "Grok 4.3", enabled: false },
    { id: "grok-3-mini", name: "Grok 3 Mini", enabled: false },
    { id: "grok-3-mini-fast", name: "Grok 3 Mini Fast", enabled: false },
  ],
} satisfies RegistryEntry;
