import type { RegistryEntry } from "../../types.js";

/**
 * Z.AI — the international GLM platform behind chat.z.ai, and its Coding Plan.
 *
 * Distinct from the `glm` entry, which is Zhipu's China platform
 * (open.bigmodel.cn): different host, different account, different bill. This is
 * the one a GLM Coding Plan subscription is used through.
 *
 * **API-key only**, and deliberately so: Z.AI's account sign-in exists but only
 * through ZCode, its own CLI, which mints its key against `zcode.z.ai` — a
 * separate product's flow, not this platform's API. See the `zcode` entry for
 * that sign-in; this one is the plain key path a user creates on the platform.
 * The Coding Plan speaks both the OpenAI and the Anthropic protocol; this entry
 * uses the OpenAI-compatible coding endpoint, and brouter translates whatever the
 * client sent into it.
 */
export default {
  id: "zai",
  alias: "zai",
  category: "apikey",
  display: {
    name: "Z.AI (GLM)",
    icon: "bolt",
    color: "#4F46E5",
    website: "https://z.ai",
  },
  apiKeyUrl: "https://z.ai/manage-apikey/apikey-list",
  /**
   * The account line the user actually needs: Z.AI's own platform issues no
   * browser grant for the API, so the key *is* the account here. (Signing in
   * with a Z.AI account exists only through ZCode — see the `zcode` provider.)
   */
  note: "Uses a Z.AI API key. Create one from your Z.AI account (the same account a GLM Coding Plan subscription is on) and paste it above; the plan's quota is served against that key. To sign in with a Z.AI account instead of pasting a key, use the separate \"ZCode\" provider. This is the international z.ai platform, not Zhipu's China endpoint (that is the separate \"GLM\" provider). The default endpoint is the Coding Plan's OpenAI-compatible base; for the pay-as-you-go platform instead, set this connection's Base URL to https://api.z.ai/api/paas/v4/chat/completions.",
  transport: {
    // The Coding Plan's OpenAI-compatible base. The plan also exposes an
    // Anthropic Messages base (https://api.z.ai/api/anthropic); a client that
    // wants that can add an "Anthropic-Compatible" connection pointed there.
    baseUrl: "https://api.z.ai/api/coding/paas/v4/chat/completions",
    format: "openai",
    // Z.AI publishes no /models listing for the coding base, so a scan will
    // fall back to the curated list below rather than replacing it.
    modelsUrl: "https://api.z.ai/api/paas/v4/models",
  },
  /**
   * Led by glm-4.6, the coding-plan workhorse and the safest id to test any
   * account with. The newer 4.7 line and the smaller/air tiers follow; a scan
   * that succeeds against the platform endpoint will fold in whatever the
   * account actually serves.
   */
  models: [
    { id: "glm-4.6", name: "GLM-4.6" },
    { id: "glm-4.7", name: "GLM-4.7" },
    { id: "glm-4.7-flash", name: "GLM-4.7 Flash" },
    { id: "glm-4.5", name: "GLM-4.5" },
    { id: "glm-4.5-air", name: "GLM-4.5 Air" },
    { id: "glm-4.5-x", name: "GLM-4.5-X" },
    { id: "glm-4.5-airx", name: "GLM-4.5-AirX" },
    { id: "glm-4.5-flash", name: "GLM-4.5 Flash" },
  ],
} satisfies RegistryEntry;
