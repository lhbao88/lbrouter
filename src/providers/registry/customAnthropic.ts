import type { RegistryEntry } from "../../types.js";

/** A user-supplied Anthropic Messages API endpoint, separate from Anthropic's fixed official API. */
export default {
  id: "custom-anthropic",
  alias: "custom-ant",
  category: "apikey",
  compatibleEndpoint: true,
  needsBaseUrl: true,
  display: {
    name: "Anthropic-Compatible",
    icon: "dns",
    color: "#D97757",
    website: "https://docs.anthropic.com/en/api/messages",
  },
  apiKeyUrl: "",
  transport: {
    baseUrl: "http://127.0.0.1:4000/v1/messages",
    format: "claude",
    headers: { "anthropic-version": "2023-06-01" },
    auth: { header: "x-api-key", scheme: "raw" },
    modelsUrl: "http://127.0.0.1:4000/v1/models",
  },
  models: [],
} satisfies RegistryEntry;
