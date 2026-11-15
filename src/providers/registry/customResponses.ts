import type { RegistryEntry } from "../../types.js";

/**
 * Any server that serves OpenAI's Responses API (`POST /v1/responses`).
 *
 * Separate from `custom` because the wire format is not chat completions: the
 * body takes `input` / `instructions` / `max_output_tokens`, tools are a flat
 * list, and the reply is a list of output items with no `choices`. Some
 * gateways (and newer OpenAI-backed servers) expose Responses only, so a
 * chat-completions connection to them would 400 on every request.
 *
 * Like `custom`, the baseUrl here is only a placeholder — each connection
 * supplies its own endpoint, and the curated model list is empty so the right
 * move is to scan the endpoint.
 */
export default {
  id: "custom-responses",
  alias: "custom-resp",
  category: "apikey",
  compatibleEndpoint: true,
  needsBaseUrl: true,
  display: {
    name: "OpenAI Responses API",
    icon: "dns",
    color: "#10A37F",
    website: "https://platform.openai.com/docs/api-reference/responses",
  },
  apiKeyUrl: "",
  transport: {
    baseUrl: "http://127.0.0.1:4000/v1/responses",
    format: "openai-responses",
    /**
     * A placeholder, like `baseUrl` above. Its presence is what tells the
     * dashboard a scan is possible; `resolveModelsUrl` rewrites the
     * connection's own baseUrl into `/models` whenever one is set.
     */
    modelsUrl: "http://127.0.0.1:4000/v1/models",
  },
  models: [],
} satisfies RegistryEntry;
