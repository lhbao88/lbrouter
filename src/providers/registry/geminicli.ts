import type { RegistryEntry } from "../../types.js";

/**
 * Gemini CLI — a Google account sign-in rather than an AI Studio API key.
 *
 * This is the same grant the `gemini` CLI uses: a Google OAuth consent for the
 * user's own account, which carries a Code Assist entitlement (the free tier
 * included with a personal account, or whatever the account's Workspace plan
 * grants). It talks to `cloudcode-pa.googleapis.com`, not to the public
 * `generativelanguage` endpoint, so it needs its own executor — see
 * `src/executors/geminicli.ts` for the request wrapper and project resolution.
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
    website: "https://github.com/google-gemini/gemini-cli",
  },
  /**
   * The redirect has to be one Google will accept for an installed-app client,
   * which means loopback: `http://127.0.0.1:<port>/...` or `http://localhost/...`
   * (RFC 8252 §7.3, and Google matches loopback redirects on host only, so any
   * port and path work). Setting PUBLIC_URL to a LAN address or a domain makes
   * this login fail at the consent screen with redirect_uri_mismatch while every
   * other provider keeps working — worth saying up front rather than debugging.
   */
  note: "Signs in with your Google account and uses its Gemini Code Assist quota. The browser must reach brouter on 127.0.0.1 or localhost — Google rejects any other redirect for this client.",
  transport: {
    // No {model} placeholder: Code Assist puts the method on the base URL and
    // the model inside the body. GeminiCliExecutor.buildUrl handles it.
    baseUrl: "https://cloudcode-pa.googleapis.com/v1internal",
    format: "gemini",
    executor: "geminicli",
  },
  oauth: {
    flow: "pkce",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    // gemini-cli's published installed-app client. See
    // ProviderOAuthConfig.clientSecret for why the secret is not a secret here.
    clientId: "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com",
    clientSecret: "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",
    scopes: [
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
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
  },
  models: [
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    { id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash Lite" },
  ],
} satisfies RegistryEntry;
