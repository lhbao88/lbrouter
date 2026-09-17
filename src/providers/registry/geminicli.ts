import type { RegistryEntry } from "../../types.js";

/**
 * Gemini CLI — a Google account sign-in rather than an AI Studio API key.
 *
 * This signs in with the user's own Google account, which carries a Code Assist
 * entitlement (the free tier included with a personal account, or whatever the
 * account's Workspace plan grants). It talks to `cloudcode-pa.googleapis.com`,
 * not to the public `generativelanguage` endpoint, so it needs its own executor —
 * see `src/executors/geminicli.ts` for the request wrapper and project resolution.
 *
 * The identity it presents is Antigravity's, not the old `gemini-cli` client:
 * Google now answers that older client with "no longer supported for Gemini Code
 * Assist for individuals — migrate to Antigravity", so a personal account signed
 * in as gemini-cli is refused at the first Code Assist call. Antigravity is the
 * supported successor, and it is the same account and the same API — only the
 * OAuth client and the `ideType` it announces differ.
 *
 * Kept separate from the `gemini` entry on purpose: same models, completely
 * different credential, endpoint and quota.
 */
export default {
  id: "geminicli",
  alias: "gcli",
  category: "oauth",
  display: {
    name: "Gemini CLI",
    icon: "google",
    color: "#1A73E8",
    website: "https://antigravity.google",
  },
  /**
   * Two ways in, depending on where brouter runs.
   *
   * Locally the loopback listener catches Google's redirect directly. Behind a
   * public domain it cannot — the client is registered as an installed app, so
   * Google only accepts `http://localhost:PORT`, and that resolves on the
   * *user's* machine. There is no device grant to fall back to either: this
   * client type answers `/device/code` with `401 Invalid client type`. So the
   * user approves in their own browser and pastes the URL they land on back into
   * the dashboard; see `publicDeployment: "manual"` below.
   */
  note: "Signs in with your Google account (via the Antigravity client) and uses its Gemini Code Assist quota. On a server, approve the sign-in in your own browser and paste the URL you land on back into the dashboard.",
  /**
   * The honest version of what this connection does.
   *
   * It is worth being plain about it rather than filing it under "how the login
   * works": the account is being spent through an entitlement Google grants to
   * its own product, while presenting that product's identity. A user agreeing
   * to that should know they are, not discover it from a suspension email.
   */
  tosWarning:
    "brouter signs in with Antigravity's own OAuth client and presents that app's identity on every request, because Gemini Code Assist quota is only served to it. Impersonating a client to reach an entitlement is against Google's terms, and using a subscription from outside its app may be too. Realistic risk: your own account used at personal volume is unlikely to be pursued, but Google can suspend the account or revoke this client at any time — and a revoked client breaks every user of this login at once. Prefer the 'gemini' provider with an AI Studio key if you want no such risk.",
  transport: {
    /**
     * The `daily-` host, not the plain one, and this is not a preference.
     *
     * `cloudcode-pa.googleapis.com` answers generate/stream for a personal Google
     * account with a bare `429 RESOURCE_EXHAUSTED` — no `error.details`, and
     * `fetchAvailableModels` on the same credentials reports the quota as
     * untouched, so it is a refusal to serve this class of client rather than an
     * exhausted account. `daily-cloudcode-pa.googleapis.com` serves the identical
     * body on the identical token. Antigravity itself splits the two hosts the
     * same way, and getting it wrong makes every model on the connection fail its
     * test with a quota message that has nothing to do with quota.
     *
     * Only the account pre-flight stays on the plain host — see
     * `src/executors/geminicli.ts`, which is also where the `{model}`-less base
     * URL is turned into `…/v1internal:generateContent`.
     */
    baseUrl: "https://daily-cloudcode-pa.googleapis.com/v1internal",
    format: "gemini",
    /**
     * A POST, and a body naming the Cloud project — Code Assist has no `GET
     * /models`. GeminiCliExecutor.fetchModels does the call; the URL is here so
     * the registry stays the one place a host is named.
     */
    modelsUrl: "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    executor: "geminicli",
  },
  oauth: {
    /**
     * A desktop installed-app client, not Google's special TV/device client.
     * Sending it to /device/code yields `401 Invalid client type`, so there is
     * no device grant to fall back on and the pasted-URL flow is the only way in
     * from a server.
     */
    publicDeployment: "manual",
    /**
     * The URI quoted to Google. Port 51121 is the one Antigravity's own CLI
     * listens on, and a Google desktop client accepts any loopback port
     * (RFC 8252 §7.3), so this is the value known to work.
     *
     * Nothing listens here on a server, and that is fine — the browser fails to
     * open the page and the user copies the URL out of the address bar, which is
     * what `completeManualLogin` expects.
     */
    manualRedirect: { port: 51121, path: "/callback", host: "localhost" },
    flow: "pkce",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    // Antigravity's published installed-app client. See
    // ProviderOAuthConfig.clientSecret for why the secret is not a secret here.
    clientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
    clientSecret: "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",
    scopes: [
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      // The two Antigravity adds over the old gemini-cli scopes; the client is
      // authorised for them and consent fails if it asks for less than it holds.
      "https://www.googleapis.com/auth/cclog",
      "https://www.googleapis.com/auth/experimentsandconfigs",
    ],
    codeChallengeMethod: "S256",
    extraAuthParams: {
      // Without access_type=offline Google returns an access token and no
      // refresh token, so the connection dies for good in an hour.
      access_type: "offline",
      /**
       * And without prompt=consent it only returns a refresh token on the very
       * first authorisation for this account+client. Anyone who has ever run
       * gemini-cli has already used that one up, so a re-auth here would come
       * back refreshless and quietly expire.
       */
      prompt: "consent",
    },
    /**
     * No `fallback` here, deliberately.
     *
     * One used to be described in this spot but was never written: this client
     * type has no device grant to fall back to (`/device/code` answers `401
     * Invalid client type`), so a device fallback could only have produced a
     * login that failed one step later with a more confusing message. The
     * server case is handled by `publicDeployment: "manual"` instead.
     */
  },
  /**
   * A fallback list, for a connection that has not been scanned yet.
   *
   * Code Assist's real catalogue comes from `fetchAvailableModels` and is both
   * larger and account-specific, so these are only the ids a fresh connection
   * tests against — every one verified to answer 200 on this endpoint. Two that
   * the catalogue advertises are deliberately absent: `gemini-2.5-pro` answers
   * `503 No capacity available` every time, and `gemini-3.1-pro-high` answers
   * `400 INVALID_ARGUMENT` (Google lists it as deprecated in favour of
   * `gemini-pro-agent`). Either one as the first entry means a working connection
   * fails its own test.
   */
  models: [
    // The catalogue's own default agent model, so an unscanned connection tests
    // against what Antigravity itself would pick.
    { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
    { id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
    { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
    { id: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)" },
    { id: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)" },
    { id: "gemini-3-flash", name: "Gemini 3 Flash" },
    { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash Lite" },
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    { id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash Lite" },
    // Not Gemini at all, but served through the same account and the same
    // Gemini-shaped request — worth having on the list rather than hidden.
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" },
    { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 (Thinking)" },
    { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
  ],
} satisfies RegistryEntry;
