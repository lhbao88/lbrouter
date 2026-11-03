import type { RegistryEntry } from "../../types.js";

export default {
  id: "activepieces",
  alias: "activepieces",
  category: "oauth",
  accountLogin: true,
  display: { name: "Activepieces", icon: "hub", color: "#6D28D9", website: "https://cloud.activepieces.com" },
  note: "Signs in with email/password and stores only the encrypted session token. Re-sign in when it expires. Uses Activepieces chat credits and leaves a chat in your account for each request. Text only; caller tools, images and generation settings are not supported. Streaming is buffered until the turn finishes. Fast, Expert and Heavy are Activepieces tiers, whose underlying models may change.",
  transport: {
    baseUrl: "https://cloud.activepieces.com/api/v1/agents/conversations",
    format: "openai",
    executor: "activepieces",
    modelsUrl: "https://cloud.activepieces.com/api/v1/ai-providers/model-options",
  },
  models: [
    { id: "fast", name: "Activepieces Fast" },
    { id: "smart", name: "Activepieces Expert" },
    { id: "premium", name: "Activepieces Heavy" },
  ],
} satisfies RegistryEntry;
