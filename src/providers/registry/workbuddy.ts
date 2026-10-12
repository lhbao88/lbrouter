import type { RegistryEntry } from "../../types.js";

/**
 * WorkBuddy — the China build of Tencent's desktop coding agent (the same family
 * as CodeBuddy), signed in with a WorkBuddy account.
 *
 * Same protocol as the `codebuddy` and `workbuddyai` entries: an external-link
 * OAuth handshake (`platform=workbuddy`) against `copilot.tencent.com`, then
 * OpenAI chat completions at `/v2/chat/completions`. What differs per build is
 * the host, the `platform` marker and the exact header set; the executor owns the
 * shared client-version constant and the attribution headers.
 *
 * The China and international builds are separate accounts and separate bills —
 * the sibling `workbuddyai` entry is the international one, `codebuddy` the
 * CodeBuddy product. All three are documented here so the difference is explicit
 * rather than a guess made from the host name.
 */
export default {
  id: "workbuddy",
  alias: "wb",
  category: "oauth",
  display: {
    name: "WorkBuddy (China)",
    icon: "work",
    color: "#0052D9",
    website: "https://copilot.tencent.com",
  },
  note: "Signs in with your WorkBuddy account — the China build (copilot.tencent.com), a different account and bill from the international build (see 'WorkBuddy AI') and from CodeBuddy.",
  tosWarning:
    "brouter signs in through WorkBuddy's own desktop sign-in flow and presents that client's identity (User-Agent, IDE and agent headers) so the account quota is served. Using a subscription from outside its own app may breach Tencent's terms, and access can be cut off without notice.",
  transport: {
    baseUrl: "https://copilot.tencent.com/v2/chat/completions",
    format: "openai",
    modelsUrl: "https://copilot.tencent.com/v3/config",
    headers: {
      "X-Domain": "copilot.tencent.com",
    },
    /**
     * WorkBuddy's chats are streamed only; a non-streaming request is refused, so
     * the router asks for a stream regardless of what the client wanted and
     * reassembles it when the client wanted an object.
     */
    forceStream: true,
    executor: "codebuddy",
  },
  oauth: {
    flow: "external-link",
    clientId: "workbuddy",
    tokenUrl: "https://copilot.tencent.com/v2/plugin/auth/token",
    stateUrl: "https://copilot.tencent.com/v2/plugin/auth/state",
    tokenPollUrl: "https://copilot.tencent.com/v2/plugin/auth/token",
    refreshUrl: "https://copilot.tencent.com/v2/plugin/auth/token/refresh",
    accountUrl: "https://copilot.tencent.com/v2/plugin/login/account",
    platform: "workbuddy",
    consentParams: { version: "2.0.0", loginSessionId: "{session}" },
    scopes: [],
    staticHeaders: {
      "X-Domain": "copilot.tencent.com",
    },
  },
  /**
   * The China build's catalogue, from the reference client's own list. The
   * `auto` alias leads because it is what the app itself defaults to and is the
   * safest id to test an account against.
   */
  models: [
    { id: "auto", name: "Auto" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "kimi-k2.7", name: "Kimi K2.7 Code" },
    { id: "minimax-m3", name: "MiniMax M3" },
    { id: "hy3", name: "Hunyuan 3" },
  ],
} satisfies RegistryEntry;
