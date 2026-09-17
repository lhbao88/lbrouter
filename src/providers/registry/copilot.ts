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
    baseUrl: "https://api.githubcopilot.com/chat/completions",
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
  models: [
    { id: "gpt-4o", name: "GPT-4o (Copilot)" },
    { id: "gpt-4o-mini", name: "GPT-4o Mini (Copilot)" },
    { id: "o1", name: "o1 (Copilot)" },
    { id: "o3-mini", name: "o3-mini (Copilot)" },
    { id: "claude-3.5-sonnet", name: "Claude 3.5 Sonnet (Copilot)" },
    { id: "claude-3.7-sonnet", name: "Claude 3.7 Sonnet (Copilot)" },
  ],
} satisfies RegistryEntry;
