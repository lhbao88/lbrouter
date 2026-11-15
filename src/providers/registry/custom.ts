import type { RegistryEntry } from "../../types.js";

/**
 * Any OpenAI-compatible server the registry does not know about: Ollama, vLLM,
 * LM Studio, llama.cpp, LiteLLM, a corporate gateway, or another brouter.
 *
 * Unlike every other entry, the baseUrl here is only a placeholder — each
 * connection supplies its own endpoint, so one entry covers all of them. The
 * curated model list is empty on purpose: local servers host arbitrary models,
 * so the right move is to scan the endpoint instead of guessing.
 */
export default {
  id: "custom",
  alias: "custom",
  category: "apikey",
  compatibleEndpoint: true,
  needsBaseUrl: true,
  display: {
    name: "OpenAI-compatible",
    icon: "dns",
    color: "#6B7280",
    website: "https://platform.openai.com/docs/api-reference/chat",
  },
  apiKeyUrl: "",
  transport: {
    baseUrl: "http://127.0.0.1:11434/v1/chat/completions",
    /**
     * A placeholder, like `baseUrl` above — the connection's own endpoint is
     * what gets asked.
     *
     * Its job is to say that this provider *can* be scanned, which decides
     * whether the dashboard offers "Scan from provider". The current value is
     * never used for a real request: `resolveModelsUrl` rewrites the
     * connection's own baseUrl into `/models` whenever one is set, which for
     * this entry is always — the endpoint is a required field. Leaving
     * `modelsUrl` off instead made the one provider whose catalogue *must* be
     * discovered by scanning look like the one provider that cannot be.
     */
    modelsUrl: "http://127.0.0.1:11434/v1/models",
    format: "openai",
  },
  models: [],
} satisfies RegistryEntry;
