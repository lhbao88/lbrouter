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
  defaultReasoningEffort: undefined as string | undefined,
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
export interface ResolvedTransport
  // `defaultReasoningEffort` is optional in the registry and stays optional here:
  // "unset" is a meaningful value — it means the endpoint's own default is the
  // right one — so `Required` must not turn it into a field that has to be filled.
  // Same reason `modelsUrl` is excepted below.
  extends Required<Omit<ProviderTransport, "modelsUrl" | "defaultReasoningEffort">> {
  modelsUrl?: string;
  defaultReasoningEffort?: string;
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
    defaultReasoningEffort:
      entry.transport.defaultReasoningEffort ?? PROVIDER_DEFAULTS.defaultReasoningEffort,
    modelsUrl: entry.transport.modelsUrl,
  };
}
