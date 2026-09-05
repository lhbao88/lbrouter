// ────────────────────────────────────────────────────────────────────────────────
// Canonical types (hub format)
// ────────────────────────────────────────────────────────────────────────────────

/**
 * "tool" is a real canonical role, not an OpenAI-only quirk: `fromOpenAI` copies
 * the inbound role verbatim and tool results arrive as their own message. Leaving
 * it out of the union did not prevent that value at runtime, it only stopped the
 * compiler from checking the branches that have to handle it.
 */
export type CanonicalRole = "user" | "assistant" | "system" | "tool";

export interface CanonicalMessage {
  role: CanonicalRole;
  content: string | CanonicalContentPart[];
  name?: string;
  toolCalls?: CanonicalToolCall[];
  toolCallId?: string; // for tool results
}

export interface CanonicalContentPart {
  type: "text" | "image_url" | "tool_use" | "tool_result";
  text?: string;
  image_url?: { url: string; detail?: "low" | "high" | "auto" };
  tool_use?: { id: string; name: string; input: unknown };
  tool_result?: { tool_call_id: string; content: string };
}

export interface CanonicalToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface CanonicalTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
  };
}

export interface CanonicalRequest {
  model: string;
  messages: CanonicalMessage[];
  system?: string;
  tools?: CanonicalTool[];
  tool_choice?: "auto" | "required" | "none" | { type: "function"; function: { name: string } };
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  reasoning?: { type: "thinking"; effort?: string }; // Anthropic thinking
  _passthrough?: unknown; // preserve unknown fields when in-format == out-format
}

// ────────────────────────────────────────────────────────────────────────────────
// Provider registry
// ────────────────────────────────────────────────────────────────────────────────

export type ProviderCategory = "apikey" | "oauth";
export type ProviderFormat = "openai" | "claude" | "gemini" | "openai-responses";
export type AuthScheme = "bearer" | "raw"; // raw = no scheme prefix
export type OAuthFlow = "pkce" | "device";

export interface ModelInfo {
  id: string;
  name: string;
}

export interface ProviderTransport {
  baseUrl: string;
  format: ProviderFormat;
  headers?: Record<string, string>;
  auth?: {
    header: string;
    scheme: AuthScheme;
  };
  executor?: string;
  forceStream?: boolean;
  /** Absolute URL used to list models (model discovery). */
  modelsUrl?: string;
}

export interface ProviderOAuthConfig {
  flow: OAuthFlow;
  clientId: string;
  /**
   * Sent with the code exchange and every refresh, when the provider's client is
   * registered as one that has a secret.
   *
   * Not a secret in the usual sense: these belong to installed applications that
   * ship the value to every user, which is why PKCE carries the actual proof of
   * possession (RFC 8252 §8.5). Google is the reason this exists — its desktop
   * clients reject a token request without `client_secret` even when PKCE is in
   * use, so a login that omits it fails at the exchange with `invalid_client`.
   */
  clientSecret?: string;
  /** Required for the pkce flow. */
  authorizeUrl?: string;
  tokenUrl: string;
  /** Required for the device flow. */
  deviceCodeUrl?: string;
  scopes: string[];
  codeChallengeMethod?: "S256" | "plain";
  refreshLeadMs?: number; // refresh this many ms before expiry
  trackRefreshAt?: boolean; // stamp lastRefreshAt for staleness tracking
  /** Extra params appended to the authorize URL. */
  extraAuthParams?: Record<string, string>;
}

export interface RegistryEntry {
  id: string;
  alias: string;
  category: ProviderCategory;
  display: {
    name: string;
    icon: string;
    color: string;
    website: string;
  };
  /** Where the user creates an API key (shown in the dashboard). */
  apiKeyUrl?: string;
  /**
   * A caveat worth knowing before picking this provider, shown in the dashboard
   * and used as the hint when its credentials are rejected. For the handful of
   * providers whose access rules cannot be met by a router, this is the only
   * honest thing to show instead of an unexplained 401.
   */
  note?: string;
  transport: ProviderTransport;
  oauth?: ProviderOAuthConfig;
  models: ModelInfo[];
}

// ────────────────────────────────────────────────────────────────────────────────
// Connection & Proxy
// ────────────────────────────────────────────────────────────────────────────────

export interface Connection {
  id: string;
  provider: string; // registry id
  label: string;
  authType: "apikey" | "oauth";
  credentials: ConnectionCredentials;
  /**
   * Overrides the registry endpoint for this connection only. Lets a single
   * "openai-compatible" provider entry serve any number of self-hosted servers.
   * Empty string means "use the provider's own baseUrl".
   */
  baseUrl: string;
  proxyIds: string[]; // assigned proxy IDs
  proxyStrategy: "none" | "round-robin" | "random";
  enabled: boolean;
  cooldownUntil: string | null;
  lastError: string | null;
  /** Relative weight for weighted load balancing (default 1). */
  weight: number;
  /** Lower number = tried first in fallback (default 0). */
  priority: number;
  /** Models discovered/added for this connection; falls back to registry models. */
  models: ModelInfo[];
  /** Rolling health/telemetry counters. */
  stats: ConnectionStats;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectionStats {
  totalRequests: number;
  totalFailures: number;
  /** Exponential moving average of request latency, ms. */
  avgLatencyMs: number;
  lastUsedAt: string | null;
  /** Consecutive failures — drives exponential cooldown backoff. */
  consecutiveFailures: number;
}

export const DEFAULT_CONNECTION_STATS: ConnectionStats = {
  totalRequests: 0,
  totalFailures: 0,
  avgLatencyMs: 0,
  lastUsedAt: null,
  consecutiveFailures: 0,
};

export interface ConnectionCredentials {
  apiKey?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  idToken?: string;
  lastRefreshAt?: string;
  providerSpecificData?: Record<string, unknown>;
}

export interface Proxy {
  id: string;
  name: string;
  url: string; // http://user:pass@host:port | socks5://host:1080
  type: "http" | "https" | "socks5";
  noProxy: string; // "localhost,.internal,10.0.0.0/8"
  isActive: boolean;
  strictProxy: boolean; // fail hard if proxy unavailable (no direct fallback)
  testStatus: "unknown" | "ok" | "fail";
  lastTestedAt: string | null;
  lastEgressIp: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

// ────────────────────────────────────────────────────────────────────────────────
// Combo & Strategy
// ────────────────────────────────────────────────────────────────────────────────

export type ComboStrategy = "fallback" | "round-robin" | "fusion" | "weighted";

export interface Combo {
  name: string; // primary key
  strategy: ComboStrategy;
  models: string[]; // ["provider/model-id", ...]
  judgeModel?: string; // for fusion
  stickyLimit?: number; // for round-robin
  tuning?: FusionTuning; // for fusion
  /** Per-model weights for the weighted strategy, index-aligned with models. */
  weights?: number[];
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FusionTuning {
  minPanel?: number; // quorum size (default 2)
  stragglerGraceMs?: number; // wait for stragglers after quorum (default 8000)
  panelHardTimeoutMs?: number; // absolute timeout (default 90000)
}

// ────────────────────────────────────────────────────────────────────────────────
// Store
// ────────────────────────────────────────────────────────────────────────────────

export interface ApiKey {
  id: string;
  keyHash: string; // sha256 of the key
  label: string;
  /** First 8 + last 4 chars, for identifying a key after creation. */
  keyPreview: string;
  lastUsedAt: string | null;
  requestCount: number;
  enabled: boolean;
  createdAt: string;
}

export interface UsageLog {
  id: string;
  ts: string;
  combo: string | null;
  model: string;
  provider: string;
  connectionId: string;
  proxyId: string | null;
  /**
   * Which of your own API keys made the request.
   *
   * Without it the usage log answers "what did brouter spend" but never "which
   * app spent it", so a key that has gone rogue — a loop in a script, a leaked
   * key — cannot be identified from the log at all. Null for requests that
   * predate the column and for internal calls with no client key.
   */
  apiKeyId: string | null;
  status: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  /** Error message when the request failed. */
  error?: string | null;
}

/** In-flight OAuth login, kept in memory until the user finishes. */
export interface OAuthSession {
  id: string;
  provider: string;
  flow: OAuthFlow;
  label: string;
  createdAt: number;
  // pkce
  codeVerifier?: string;
  state?: string;
  redirectUri?: string;
  authUrl?: string;
  // device
  deviceCode?: string;
  userCode?: string;
  verificationUri?: string;
  interval?: number;
  expiresAt?: number;
  // result
  status: "pending" | "success" | "error";
  error?: string;
  connectionId?: string;
}

// ────────────────────────────────────────────────────────────────────────────────
// Resolved target (after combo expansion)
// ────────────────────────────────────────────────────────────────────────────────

export interface ResolvedTarget {
  provider: string;
  model: string;
  connection: Connection;
  proxy: Proxy | null;
  /** Weight carried from the combo/connection, used by the weighted strategy. */
  weight?: number;
}

// ────────────────────────────────────────────────────────────────────────────────
// Error classification
// ────────────────────────────────────────────────────────────────────────────────

export interface ErrorClassification {
  shouldFallback: boolean;
  cooldownMs: number;
  retryAfter: string | null; // ISO timestamp
}

// ────────────────────────────────────────────────────────────────────────────────
// Proxy config (resolved per request)
// ────────────────────────────────────────────────────────────────────────────────

export interface ProxyConfig {
  enabled: boolean;
  url: string; // normalized http://... or socks5://...
  type: "http" | "https" | "socks5";
  noProxy: string;
  strictProxy: boolean;
  /**
   * The connection is pinned to proxies and none of them is usable right now —
   * every one is inactive, or the row is gone. `url` is empty. A strict
   * connection has to fail here: falling through to a direct request would send
   * traffic from the host's own address, which is the one thing the assignment
   * ruled out.
   */
  unavailable?: boolean;
}
