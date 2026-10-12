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
   * The international build's catalogue. Unlike the China build these are the
   * service's own aliases (`default-model`, `fast-model`, …) rather than vendor
   * ids — which is what this build serves, so they are listed as they are.
   */
  models: [
    { id: "default-model", name: "Default" },
    { id: "fast-model", name: "Fast" },
    { id: "balanced-model", name: "Balanced" },
    { id: "primary-model", name: "Primary" },
    { id: "deep-model", name: "Deep" },
  ],
} satisfies RegistryEntry;
