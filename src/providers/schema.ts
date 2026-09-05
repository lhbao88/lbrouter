import type { ProviderTransport, RegistryEntry } from "../types.js";

export const PROVIDER_DEFAULTS = {
  format: "openai" as const,
  headers: {} as Record<string, string>,
  auth: {
    header: "Authorization",
    scheme: "bearer" as const,
  },
  executor: "default",
  forceStream: false,
};

export const ENDPOINT_DEFAULTS = {
  openai: {
    chat: "/chat/completions",
    models: "/models",
  },
  claude: {
    chat: "/messages",
    models: "/models",
  },
  gemini: {
    chat: "/{model}:streamGenerateContent",
    models: "/models",
  },
};

/** Transport config plus the registry metadata the executors need at runtime. */
export interface ResolvedTransport extends Required<Omit<ProviderTransport, "modelsUrl">> {
  modelsUrl?: string;
  /** Registry id, kept so executors can look themselves up. */
  id: string;
  alias: string;
  category: RegistryEntry["category"];
  models: RegistryEntry["models"];
  oauth?: RegistryEntry["oauth"];
}

/**
 * Merge a registry entry with the defaults into a flat transport object.
 * This is the single source of truth used by executors at request time.
 */
export function buildTransport(entry: RegistryEntry): ResolvedTransport {
  return {
    id: entry.id,
    alias: entry.alias,
    category: entry.category,
    models: entry.models,
    oauth: entry.oauth,
    baseUrl: entry.transport.baseUrl,
    format: entry.transport.format ?? PROVIDER_DEFAULTS.format,
    headers: { ...PROVIDER_DEFAULTS.headers, ...(entry.transport.headers ?? {}) },
    auth: entry.transport.auth ?? { ...PROVIDER_DEFAULTS.auth },
    executor: entry.transport.executor ?? PROVIDER_DEFAULTS.executor,
    forceStream: entry.transport.forceStream ?? PROVIDER_DEFAULTS.forceStream,
    modelsUrl: entry.transport.modelsUrl,
  };
}
