import type { RegistryEntry } from "../../types.js";

/**
 * Command Code — an agent-plan aggregator (commandcode.ai).
 *
 * An account *is* a Command Code API key: there is no separate credential and
 * nothing to refresh. Two ways to get one, and both are offered here:
 *
 *  - **Sign in** through Command Code Studio, which approves a key for this
 *    machine and posts it back to a loopback listener. That handshake is
 *    Command Code's own (`flow: "commandcode"`) — no code to exchange, and the
 *    key does not expire, so there is no refresh.
 *  - **Paste a key** from commandcode.ai/settings/keys.
 *
 * Plans other than Go are served on the Provider API, which speaks **both**
 * protocols (OpenAI at `/provider/v1/chat/completions`, Anthropic at
 * `/provider/v1/messages`); this entry uses the OpenAI one. The Go plan has no
 * Provider API access at all — its key is only taken at the CLI's own
 * `/alpha/generate` in a private format — so a Go account cannot be served here,
 * and the connection test says so rather than failing obscurely.
 */
export default {
  id: "commandcode",
  alias: "cc",
  category: "oauth",
  display: {
    name: "Command Code",
    icon: "terminal",
    color: "#0F172A",
    website: "https://commandcode.ai",
  },
  apiKeyUrl: "https://commandcode.ai/settings/keys",
  note: "Sign in through Command Code Studio, or paste a key from commandcode.ai/settings/keys — both are the same account credential, which does not expire. Studio's sign-in delivers the key to a loopback address on the machine running the browser, so on a hosted router only the API key works. The Provider API serves every plan except Go; a Go-plan key is only accepted at the CLI's own endpoint and cannot be used through this router.",
  tosWarning:
    "brouter signs in the way Command Code's own CLI does — Studio approves a key for this machine — and requests are sent as that client. Using a plan from outside its own app may breach Command Code's terms, and access can be cut off without notice.",
  transport: {
    baseUrl: "https://api.commandcode.ai/provider/v1/chat/completions",
    format: "openai",
    /**
     * The Provider API does list its models, in the OpenAI shape, keyed by the
     * same bearer the chats use. A scan replaces the curated list below with
     * whatever the account is actually served — which matters here because the
     * plans differ in what they include.
     */
    modelsUrl: "https://api.commandcode.ai/provider/v1/models",
    executor: "commandcode",
  },
  oauth: {
    flow: "commandcode",
    // Required by the type; this handshake has no OAuth client — Studio mints
    // the key server-side.
    clientId: "commandcode-cli",
    tokenUrl: "",
    scopes: [],
  },
  /**
   * The CLI's catalogue. `claude-sonnet-5` leads: it is the everyday model and
   * the safest id to test an account against.
   */
  models: [
    { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "gpt-6-sol", name: "GPT-6 Sol" },
    { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
    { id: "moonshotai/Kimi-K3", name: "Kimi K3" },
    { id: "zai-org/GLM-5.3", name: "GLM-5.3" },
    { id: "MiniMaxAI/MiniMax-M3", name: "MiniMax M3" },
  ],
} satisfies RegistryEntry;
