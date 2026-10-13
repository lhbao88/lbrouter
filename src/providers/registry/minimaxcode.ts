import type { RegistryEntry } from "../../types.js";

/**
 * MiniMax Code — MiniMax's coding-agent account, signed in with the account
 * itself rather than an API key.
 *
 * Distinct from a pay-as-you-go MiniMax platform key: this is the account behind
 * MiniMax's own agent (the "M Plan"), with its own bill, and it speaks the
 * **Anthropic Messages API** — not MiniMax's OpenAI-compatible platform API —
 * at `agent.minimax.io/mavis/api/v1/llm/v1`. The executor adds the client
 * headers that endpoint expects.
 *
 * The sign-in is an RFC 8628 device grant with PKCE bolted on: the challenge
 * goes on `/oauth2/device/code` and the verifier on every `/oauth2/token` poll.
 * That pairing is why this entry sets `codeChallengeMethod` — a device flow
 * without it would be rejected by the token endpoint.
 */
export default {
  id: "minimaxcode",
  alias: "mmc",
  category: "oauth",
  display: {
    name: "MiniMax Code",
    icon: "smart_toy",
    color: "#EE4D2D",
    website: "https://www.minimax.io",
  },
  note: "Signs in with your MiniMax account (the M Plan) and uses its agent quota — not the pay-as-you-go platform key. This is the international site; the China build is the separate \"MiniMax Code (CN)\" provider.",
  tosWarning:
    "brouter signs in through MiniMax Code's own device-grant client and presents that agent's identity (User-Agent and session headers) so the plan's quota is served. Using a subscription from outside its own app may breach MiniMax's terms, and access can be cut off without notice.",
  transport: {
    /**
     * The Anthropic Messages path, which this account is served on. The OpenAI
     * shape the platform key uses is a different account and a different host.
     */
    baseUrl: "https://agent.minimax.io/mavis/api/v1/llm/v1/messages",
    format: "claude",
    /**
     * No public model listing on this base — MiniMax Code carries its own
     * catalogue — so a scan keeps the curated list below.
     */
    executor: "minimaxcode",
  },
  oauth: {
    flow: "device",
    clientId: "mcode-public",
    deviceCodeUrl: "https://account.minimax.io/oauth2/device/code",
    tokenUrl: "https://account.minimax.io/oauth2/token",
    scopes: ["agent.default"],
    // Demanded by the device-code request, and not an OAuth scope.
    extraAuthParams: { audience: "agent-backend" },
    // What pairs the device grant with PKCE; see the entry doc above.
    codeChallengeMethod: "S256",
  },
  /**
   * MiniMax Code's own catalogue. M3 leads: it is the everyday model and the
   * safest id to test an account against.
   */
  models: [
    { id: "MiniMax-M3", name: "MiniMax M3" },
    { id: "MiniMax-M3.1-Flash-Preview", name: "MiniMax M3.1 Flash (Preview)" },
    { id: "MiniMax-M2.7", name: "MiniMax M2.7" },
    { id: "MiniMax-M2.7-highspeed", name: "MiniMax M2.7 Highspeed" },
  ],
} satisfies RegistryEntry;
