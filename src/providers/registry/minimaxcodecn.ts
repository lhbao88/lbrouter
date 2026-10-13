import type { RegistryEntry } from "../../types.js";

/**
 * MiniMax Code (CN) — the China build of MiniMax's coding-agent account.
 *
 * Same protocol and same client as `minimaxcode`; only the hosts differ
 * (`account.minimax.cn` for OAuth, `agent.minimax.cn` for chats), as the two
 * have separate accounts and bills. Kept as its own entry rather than a Base URL
 * on the international one, because the OAuth hosts travel with the registry
 * entry and cannot be switched per connection.
 */
export default {
  id: "minimaxcodecn",
  alias: "mmccn",
  category: "oauth",
  display: {
    name: "MiniMax Code (CN)",
    icon: "smart_toy",
    color: "#EE4D2D",
    website: "https://www.minimaxi.com",
  },
  note: "Signs in with your MiniMax account on the China site (minimax.cn) — a different account and bill from the international build (see \"MiniMax Code\").",
  tosWarning:
    "brouter signs in through MiniMax Code's own device-grant client and presents that agent's identity (User-Agent and session headers) so the plan's quota is served. Using a subscription from outside its own app may breach MiniMax's terms, and access can be cut off without notice.",
  transport: {
    baseUrl: "https://agent.minimax.cn/mavis/api/v1/llm/v1/messages",
    format: "claude",
    executor: "minimaxcode",
  },
  oauth: {
    flow: "device",
    clientId: "mcode-public",
    deviceCodeUrl: "https://account.minimax.cn/oauth2/device/code",
    tokenUrl: "https://account.minimax.cn/oauth2/token",
    scopes: ["agent.default"],
    extraAuthParams: { audience: "agent-backend" },
    codeChallengeMethod: "S256",
  },
  models: [
    { id: "MiniMax-M3", name: "MiniMax M3" },
    { id: "MiniMax-M3.1-Flash-Preview", name: "MiniMax M3.1 Flash (Preview)" },
    { id: "MiniMax-M2.7", name: "MiniMax M2.7" },
    { id: "MiniMax-M2.7-highspeed", name: "MiniMax M2.7 Highspeed" },
  ],
} satisfies RegistryEntry;
