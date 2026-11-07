import type { RegistryEntry } from "../../types.js";

/**
 * Perch AI (chat.perchai.app) — grounded, citation-first chat run as an agent
 * turn on Perch's own hosted proxy.
 *
 * Perch has no API keys. Its web app and CLI sign in through a Supabase project
 * (Google or GitHub), and every turn carries that session's access token. So the
 * sign-in is a browser PKCE grant with a loopback redirect (`flow: "perch"`),
 * exactly as the CLI does; the token is a JWT that refreshes, which brouter keeps
 * alive on its own. It requires the browser on the same machine as brouter and
 * cannot run on a public deployment.
 *
 * Requests go to `/api/perch-terminal/model-call`, an OpenAI-shaped proxy that
 * answers in Perch's own SSE; `PerchExecutor` translates it. Beyond the session
 * token, each turn is authorized by a short-lived turn ticket fetched first.
 *
 * Model ids are the app's own names, which Perch maps to a backing provider; the
 * catalogue moves often and this list is a starting point rather than a scan.
 */
export default {
  id: "perch",
  alias: "perch",
  category: "oauth",
  /**
   * Hidden from the add-provider pickers. Perch's terms forbid using its hosted
   * models from any client but its own Web/Desktop/CLI ("Direct API access is not
   * included… may result in account suspension"), and the server enforces it with
   * `perch_surface_required` — so a Pro account cannot be routed through brouter.
   * The entry stays resolvable so an existing connection still renders, but it is
   * no longer offered; adding it would only lead a user into a policy wall.
   */
  hidden: true,
  display: {
    name: "Perch AI",
    icon: "sparkles",
    color: "#1F2937",
    website: "https://chat.perchai.app",
  },
  note: "Sign in with the Google or GitHub account you use for Perch. Only the session tokens are stored, encrypted; they refresh automatically. Each turn creates a guest conversation on Perch's side and spends that account's plan allowance. The sign-in redirect goes to a localhost address: locally brouter catches it, and on a public deployment your browser lands on a dead localhost page and you paste that URL back. Generation settings such as max_tokens and temperature are not forwarded; tool calls Perch makes internally are not surfaced to your client.",
  tosWarning:
    "brouter signs in the way Perch's own CLI does and sends turns as that client against Perch's hosted models. Using a plan from outside Perch's own app may breach its terms, and access can be cut off without notice.",
  transport: {
    baseUrl: "https://app.perchai.app/api/perch-terminal/model-call",
    format: "openai",
    executor: "perch",
  },
  oauth: {
    // Bespoke: a Supabase-brokered PKCE grant with a loopback redirect, a JSON
    // token exchange, and a JSON refresh. The URLs here are informational — the
    // flow builds them from the Supabase project in `src/oauth/perch.ts`.
    flow: "perch",
    clientId: "perch-supabase",
    authorizeUrl: "https://zlfuvsfjtgsdtqcaykia.supabase.co/auth/v1/authorize",
    tokenUrl: "https://zlfuvsfjtgsdtqcaykia.supabase.co/auth/v1/token?grant_type=pkce",
    scopes: [],
    refreshProtocol: "perch",
    /**
     * The sign-in redirect lands on a loopback on the user's own machine. Locally
     * brouter listens on it; on a deployment nothing can receive it, so the
     * browser's redirect fails and the user pastes the URL back — the same
     * paste-back flow Gemini CLI uses (`manualRedirect` names the URI quoted to
     * Supabase, on a loopback port nothing listens on server-side).
     */
    publicDeployment: "manual",
    manualRedirect: { port: 20181, path: "/callback", host: "127.0.0.1" },
  },
  models: [
    { id: "claude-opus-5.5", name: "Claude Opus 5.5" },
    { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
    { id: "claude-haiku-5.5", name: "Claude Haiku 5.5" },
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { id: "gemini-4-argon", name: "Gemini 4 Argon" },
    { id: "grok-4.7", name: "Grok 4.7" },
    { id: "kimi-3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "glm-5.3", name: "GLM-5.3" },
    { id: "minimax-m3", name: "MiniMax M3" },
    { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash" },
  ],
} satisfies RegistryEntry;