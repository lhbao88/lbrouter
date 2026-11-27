import type { RegistryEntry } from "../../types.js";

export default {
  id: "copilot",
  alias: "cop",
  category: "oauth",
  display: {
    name: "GitHub Copilot",
    icon: "code",
    color: "#24292F",
    website: "https://github.com/features/copilot",
  },
  /**
   * Copilot's API is served to the editor extension, and the headers say so.
   *
   * The sign-in itself is an ordinary GitHub device grant, so there is nothing
   * hidden about the credential. What the *request* does is claim to be VS Code
   * with the Copilot Chat extension installed — the client id is that
   * extension's, and the editor headers name it — and that is the part worth
   * stating.
   */
  tosWarning:
    "brouter signs in with the Copilot Chat extension's OAuth client and sends that extension's headers (Editor-Version, Copilot-Integration-Id) so Copilot's API serves it. Using a Copilot subscription from outside a supported editor may breach GitHub's terms, and access can be withdrawn without notice.",
  transport: {
    /**
     * The bare host. Which path a request takes depends on the model — Claude
     * models are served on `/v1/messages`, the GPT-5.x/6.x line, Grok and MAI on
     * `/responses`, and Gemini/Kimi/older models on `/chat/completions`.
     * `CopilotExecutor` appends the right one per model; a fixed
     * `/chat/completions` here would 400 nearly every current model.
     */
    baseUrl: "https://api.githubcopilot.com",
    format: "openai",
    headers: {
      "Editor-Version": "vscode/1.95.0",
      "Editor-Plugin-Version": "copilot-chat/0.22.4",
      "Openai-Intent": "conversation-panel",
      "Copilot-Integration-Id": "vscode-chat",
    },
    modelsUrl: "https://api.githubcopilot.com/models",
    // The GitHub token from the device flow is not accepted here — it has to be
    // exchanged for a short-lived Copilot token first, which is what this does.
    executor: "copilot",
  },
  oauth: {
    flow: "device",
    deviceCodeUrl: "https://github.com/login/device/code",
    tokenUrl: "https://github.com/login/oauth/access_token",
    clientId: "Iv1.b507a08c87ecfe98",
    scopes: ["read:user"],
  },
  /**
   * The catalogue Copilot serves today, grouped by the endpoint each group
   * lives on (see `CopilotExecutor.formatFor`). This is the *fallback* list
   * shown before a scan and when an account's own catalogue cannot be read —
   * a live account is scanned for its real list. Ids that need a different
   * surface from the default are the point of the grouping; keep a new id on
   * the right line or it will be sent to the wrong endpoint.
   */
  models: [
    // /v1/messages (Anthropic)
    { id: "claude-opus-5.5", name: "Claude Opus 5.5" },
    { id: "claude-opus-5", name: "Claude Opus 5" },
    { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
    { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "claude-haiku-5.5", name: "Claude Haiku 5.5" },
    { id: "claude-haiku-4.5", name: "Claude Haiku 4.5" },
    // /responses (OpenAI Responses)
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { id: "gpt-6-sol", name: "GPT-6 Sol" },
    { id: "gpt-6-luna", name: "GPT-6 Luna" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { id: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
    { id: "grok-4.7", name: "Grok 4.7" },
    { id: "grok-4.6", name: "Grok 4.6" },
    { id: "mai-code-2", name: "MAI Code 2" },
    { id: "mai-code-2-flash", name: "MAI Code 2 Flash" },
    { id: "mai-code-1.1-flash", name: "MAI Code 1.1 Flash" },
    // /chat/completions (OpenAI Chat)
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { id: "gemini-4-argon", name: "Gemini 4 Argon" },
    { id: "kimi-k3", name: "Kimi K3" },
  ],
} satisfies RegistryEntry;
