import type { RegistryEntry } from "../../types.js";

/**
 * WorkBuddy AI — the international build of Tencent's WorkBuddy agent, at
 * `workbuddy.ai`. The sibling of the `workbuddy` entry (China build); separate
 * account, separate bill, and a `platform=workbuddy-ai` marker so the sign-in
 * page and the token poll agree on which build is being signed in to.
 *
 * Distinguished from the China build in exactly two ways that matter: the host,
 * and one extra attribution header (`X-Agent-Type: main`, set in the transport
 * headers below because it is a property of the build rather than of the request
 * or the account).
 */
export default {
  id: "workbuddyai",
  alias: "wbai",
  category: "oauth",
  display: {
    name: "WorkBuddy AI",
    icon: "work_outline",
    color: "#0EA5E9",
    website: "https://www.workbuddy.ai",
  },
  note: "Signs in with your WorkBuddy AI account — the international build (workbuddy.ai). This is not the China build ('WorkBuddy') and not CodeBuddy; each is a separate account and bill.",
  tosWarning:
    "brouter signs in through WorkBuddy AI's own desktop sign-in flow and presents that client's identity (User-Agent, IDE and agent headers) so the account quota is served. Using a subscription from outside its own app may breach Tencent's terms, and access can be cut off without notice.",
  transport: {
    baseUrl: "https://www.workbuddy.ai/v2/chat/completions",
    format: "openai",
    modelsUrl: "https://www.workbuddy.ai/v3/config",
    headers: {
      "X-Domain": "www.workbuddy.ai",
      // The international client sends this; the China build's does not.
      "X-Agent-Type": "main",
    },
    forceStream: true,
    executor: "codebuddy",
  },
  oauth: {
    flow: "external-link",
    clientId: "workbuddy-ai",
    tokenUrl: "https://www.workbuddy.ai/v2/plugin/auth/token",
    stateUrl: "https://www.workbuddy.ai/v2/plugin/auth/state",
    tokenPollUrl: "https://www.workbuddy.ai/v2/plugin/auth/token",
    refreshUrl: "https://www.workbuddy.ai/v2/plugin/auth/token/refresh",
    accountUrl: "https://www.workbuddy.ai/v2/plugin/login/account",
    platform: "workbuddy-ai",
    consentParams: { version: "2.0.0", loginSessionId: "{session}" },
    scopes: [],
    staticHeaders: {
      "X-Domain": "www.workbuddy.ai",
      "X-Agent-Type": "main",
    },
  },
  /**
   * A fallback catalogue for a connection that has not been scanned.
   *
   * This build serves *both* the service's own aliases (`default-model`,
   * `fast-model`, …) and concrete vendor ids, and it is the vendor ids that are
   * worth leading with: an alias hides which model actually answered, and the
   * `default-model`/`fast-model` names carry no vendor identity to pick by. They
   * are listed last for the caller who wants whatever the service considers the
   * default. The real list comes from `/v3/config`; a scan replaces this.
   */
  models: [
    { id: "gpt-5.5", name: "GPT-5.5" },
    { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "kimi-k3", name: "Kimi K3" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "minimax-m3", name: "MiniMax M3" },
    { id: "hy3", name: "Hunyuan 3" },
  ],
} satisfies RegistryEntry;
