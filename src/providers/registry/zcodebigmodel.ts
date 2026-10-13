import type { RegistryEntry } from "../../types.js";

/**
 * ZCode (BigModel) — the China platform 智谱 (bigmodel.cn), signed in with a
 * BigModel account through ZCode.
 *
 * The sibling of the `zcode` entry: same flow, same client, but a different
 * platform — `open.bigmodel.cn` rather than `api.z.ai`, and a business token
 * that comes straight from the sign-in rather than through Z.ai's exchange.
 * Separate accounts and bills, so it is its own entry rather than a Base URL on
 * the international one; the flow's hosts travel with the registry entry.
 */
export default {
  id: "zcodebigmodel",
  alias: "zcbm",
  category: "oauth",
  display: {
    name: "ZCode (BigModel)",
    icon: "bolt",
    color: "#1E40AF",
    website: "https://bigmodel.cn",
  },
  note: "Signs in with your 智谱 (BigModel) account through ZCode and serves your GLM Coding Plan quota — or ZCode's free Start Plan. This is the China platform; for the international one (Z.AI) use the separate \"ZCode (Z.AI)\" provider.",
  tosWarning:
    "brouter signs in through ZCode's own client, and on the free Start Plan it sends that client's identity — its User-Agent, its prompt and its headers — because the Start Plan is served to no other caller. Using a subscription outside its own app may breach Zhipu's terms, and the Start Plan route can be gated or withdrawn at any time.",
  transport: {
    // `/v1/messages` under the platform's `/api/anthropic` base; dropping the
    // `/v1` reaches the site's HTML instead of the API. See the `zcode` entry.
    baseUrl: "https://open.bigmodel.cn/api/anthropic/v1/messages",
    format: "claude",
    // The catalogue comes from ZCode's provider config, not this host; see the
    // sibling `zcode` entry and `fetchModels` in `src/executors/zcode.ts`.
    modelsUrl: "https://zcode.z.ai/api/v1/client/configs",
    executor: "zcode",
  },
  oauth: {
    flow: "zcode",
    zcodeSite: "bigmodel",
    clientId: "zcode-cli",
    tokenUrl: "",
    scopes: [],
  },
  models: [
    { id: "GLM-5.3", name: "GLM-5.3" },
    { id: "GLM-5.3-Flash", name: "GLM-5.3-Flash" },
    { id: "GLM-5.2", name: "GLM-5.2" },
    { id: "GLM-5-Turbo", name: "GLM-5-Turbo" },
  ],
} satisfies RegistryEntry;
