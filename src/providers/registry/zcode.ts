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
    /**
     * The Anthropic Messages path, `/v1/messages` under the platform's
     * `/api/anthropic` base. The `/v1` is not optional: without it the host
     * answers the site's own HTML page rather than the API, which surfaces as a
     * 404 once the request is authenticated.
     */
    baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
    format: "claude",
    /**
     * Not a `GET /models` list: the scan makes its own call to ZCode's provider
     * config, which is where the catalogue lives — see `fetchModels` in
     * `src/executors/zcode.ts`. The URL here is the one entry that is a real
     * request, so its presence is what tells the dashboard a scan exists.
     */
    modelsUrl: "https://zcode.z.ai/api/v1/client/configs",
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
   * What a scan falls back on before it has run.
   *
   * These are the ids ZCode's current config serves a paying plan (`GLM-5.3`
   * first — the workhorse, and the one id a paying account is certainly served),
   * read from that document rather than guessed. The Start Plan is served fewer,
   * which is exactly what the scan resolves and this cannot.
   */
  models: [
    { id: "GLM-5.3", name: "GLM-5.3" },
    { id: "GLM-5.3-Flash", name: "GLM-5.3-Flash" },
    { id: "GLM-5.2", name: "GLM-5.2" },
    { id: "GLM-5-Turbo", name: "GLM-5-Turbo" },
  ],
} satisfies RegistryEntry;
