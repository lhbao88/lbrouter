import type { RegistryEntry } from "../../types.js";

/**
 * ZCode — Z.AI's coding CLI, signed in with a Z.AI account.
 *
 * This is the account path to Z.AI, separate from the `zai` API-key entry: a
 * Z.AI account signs in here through ZCode's own flow, and the plan it holds
 * (its own GLM Coding Plan, a team seat, or ZCode's free Start Plan) is what
 * serves the requests. `zai` remains the plain key path.
 *
 * The sign-in is bespoke (`flow: "zcode"`): the provider mints a flow id and a
 * consent URL to open, the router polls the flow, and the session token it gets
 * back still has to be exchanged for the account's key — or recognised as the
 * Start Plan, which has no key and is spent through `zcode.z.ai` directly.
 *
 * The China platform (智谱, bigmodel.cn) is the separate `zcodebigmodel` entry:
 * different account, different bill, different hosts.
 */
export default {
  id: "zcode",
  alias: "zcode",
  category: "oauth",
  display: {
    name: "ZCode (Z.AI)",
    icon: "bolt",
    color: "#4F46E5",
    website: "https://zcode.z.ai",
  },
  note: "Signs in with your Z.AI account through ZCode and serves your GLM Coding Plan quota — or ZCode's free Start Plan if the account has no plan of its own. This is Z.AI's international platform; for the China platform (智谱) use the separate \"ZCode (BigModel)\" provider, and for a plain API key use \"Z.AI (GLM)\".",
  tosWarning:
    "brouter signs in through ZCode's own client, and on the free Start Plan it sends that client's identity — its User-Agent, its prompt and its headers — because the Start Plan is served to no other caller. Using a subscription outside its own app may breach Z.AI's terms, and the Start Plan route can be gated or withdrawn at any time. An account with its own GLM Coding Plan sends only the agent's own request.",
  transport: {
    /**
     * A coding plan's key is used against the platform's Anthropic Messages base.
     * The Start Plan's base is chosen at request time instead, because it depends
     * on what the sign-in resolved to — see `src/executors/zcode.ts`.
     */
    baseUrl: "https://api.z.ai/api/anthropic/messages",
    format: "claude",
    executor: "zcode",
  },
  oauth: {
    flow: "zcode",
    zcodeSite: "zai",
    // Required by the type and unused by this flow: the handshake has no OAuth
    // client id — ZCode mints the flow server-side.
    clientId: "zcode-cli",
    tokenUrl: "",
    scopes: [],
  },
  /**
   * The coding plan's catalogue as the platform lists it. `glm-4.6` leads: it is
   * the workhorse and the safest id to test a connection against. A scan does not
   * replace this — the coding base publishes no list — so these are what a picker
   * shows until the account's own set is known.
   */
  models: [
    { id: "glm-4.6", name: "GLM-4.6" },
    { id: "glm-4.7", name: "GLM-4.7" },
    { id: "glm-4.7-flash", name: "GLM-4.7 Flash" },
    { id: "glm-4.5", name: "GLM-4.5" },
    { id: "glm-4.5-air", name: "GLM-4.5 Air" },
  ],
} satisfies RegistryEntry;
