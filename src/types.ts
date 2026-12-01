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
  /**
   * An Anthropic prompt-cache breakpoint the caller placed on this message's
   * last content block (`cache_control: {type:"ephemeral"}`).
   *
   * Carried out of band rather than inline on a content part on purpose: only
   * the Claude output re-emits it, and `toOpenAI`/`toGemini` copy `content`
   * verbatim — a marker left inside a part would be forwarded to an
   * OpenAI-compatible upstream that has no concept of it and answer a 400. Kept
   * here, it survives the round trip to an Anthropic upstream (where it saves
   * up to ~90% on the cached prefix) and is invisible to every other dialect.
   */
  cacheControl?: unknown;
  /**
   * A Responses `reasoning` item this assistant turn produced, carried so the
   * Responses output can replay it where the backend expects it.
   *
   * Out-of-band for the same reason as `cacheControl`: `toOpenAI`/`toGemini`
   * copy `content` verbatim and neither dialect has a place for it. Only the
   * Responses surface reads it back, and only the backend that produced it can
   * use it — the blob is encrypted against that account and model.
   */
  reasoningItem?: unknown;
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

/**
 * Token counts read off one upstream reply, in brouter's own vocabulary.
 *
 * `cacheReadTokens`/`cacheWriteTokens` are the prompt-cache halves the providers
 * report apart from `promptTokens` (see `UsageLog`). Every parser fills all four
 * — 0 where the provider reported nothing — so a caller can sum them without
 * probing for which dialect produced the reply.
 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  /** All cache writes; the one-hour part is included in this total. */
  cacheWriteTokens: number;
  /**
   * How much of `cacheWriteTokens` went into a one-hour cache.
   *
   * Anthropic bills an hour-long write at twice the input price rather than
   * 1.25x, so the two cannot be priced off one number. Every other provider (and
   * a Claude without the extended-TTL beta) leaves this 0 and all writes are
   * five-minute.
   */
  cacheWrite1hTokens?: number;
}

export interface CanonicalTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
  };
  /** Anthropic prompt-cache breakpoint on this tool; only the Claude output re-emits it. */
  cacheControl?: unknown;
}

/**
 * How one declared tool has to be answered.
 *
 * A Responses request can declare a tool that the other dialects have no shape
 * for — a freeform `custom` tool, or a child of a `namespace` wrapper — so the
 * declaration is flattened to a named function on the way out and the identity
 * it came from is kept here, for the answer coming back. Without it a
 * `custom_tool_call` is reported to the client as an ordinary `function_call`,
 * which hands a freeform tool a JSON blob where its grammar expects raw text.
 *
 * Carried on the canonical request rather than derived at response time because
 * the two halves are translated by different functions, and only the request
 * knows what was declared.
 */
export interface ToolIdentity {
  /** The name sent upstream, namespace-qualified when the tool was nested. */
  wireName: string;
  /** The name the client declared, without its namespace. */
  localName: string;
  /** The owning namespace, when the tool arrived inside one. */
  namespace?: string;
  /** Declared as a freeform tool, so its payload is a string rather than JSON. */
  custom: boolean;
}

export interface CanonicalRequest {
  model: string;
  messages: CanonicalMessage[];
  system?: string;
  /**
   * The system prompt as its original blocks, kept only when a caller set an
   * Anthropic prompt-cache breakpoint the flattened `system` string cannot
   * carry. `system` is still populated for every other dialect (which read the
   * string); the Claude output prefers these blocks so a `cache_control` on the
   * system prefix survives the round trip.
   */
  systemBlocks?: Array<{ text: string; cacheControl?: unknown }>;
  tools?: CanonicalTool[];
  tool_choice?: "auto" | "required" | "none" | { type: "function"; function: { name: string } };
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  reasoning?: { type: "thinking"; effort?: string }; // Anthropic thinking
  /**
   * What each sent tool was declared as, so the reply can be answered in kind.
   *
   * Only the Responses surface fills this in, and only the Responses response
   * translation reads it — every other dialect declares plain functions and has
   * no second shape to report.
   */
  toolIdentities?: ToolIdentity[];
  /**
   * Claude Desktop's request for the *provider's* Auto mode safety review.
   *
   * A 3P session routed through a gateway does not check risky actions locally:
   * it sends this field describing the session and expects the verdict back in
   * `safeguard_results`. Anthropic's gateway contract says a gateway must pass
   * it through unchanged, so it is carried as its own field rather than in
   * `_passthrough` — the OpenAI surface would otherwise forward it to an
   * upstream that cannot read it, and the Claude surface used to drop it. Kept
   * opaque: its shape changes between Claude Desktop versions.
   */
  safeguards?: unknown;
  _passthrough?: unknown; // preserve unknown fields when in-format == out-format
}

// ────────────────────────────────────────────────────────────────────────────────
// Provider registry
// ────────────────────────────────────────────────────────────────────────────────

export type ProviderCategory = "apikey" | "oauth";
export type ProviderFormat = "openai" | "claude" | "gemini" | "openai-responses";
export type AuthScheme = "bearer" | "raw"; // raw = no scheme prefix
/**
 * "external-link" is the third grant brouter speaks, alongside PKCE and RFC 8628
 * device code. The provider mints its own consent URL and a `state`, the user
 * approves in a browser, and the router polls a token endpoint by that state
 * until the token appears — no code to exchange, no device code to type in.
 * CodeBuddy is the provider it was added for; see `src/oauth/externalLink.ts`.
 */
export type OAuthFlow = "pkce" | "device" | "external-link" | "zcode" | "commandcode" | "perch";

/** What a per-model test found, kept so the picker can show which ids work. */
export interface ModelTestResult {
  ok: boolean;
  /** ISO timestamp of the test. */
  at: string;
  latencyMs?: number;
  status?: number;
  error?: string;
  /**
   * Consecutive live-traffic failures on this model, per connection.
   *
   * Distinct from `ok`, which is a one-off test verdict: this counts the run of
   * *real requests* that failed on the id, and is what drives auto-disable (see
   * `noteModelFailure`). Reset to 0 on any success. Absent on a model that has
   * not carried traffic.
   */
  failures?: number;
}

export interface ModelInfo {
  id: string;
  name: string;
  /**
   * Absent means enabled.
   *
   * A scan returns a provider's whole catalogue, most of which a given account
   * has no use for, so models can be switched off individually instead of being
   * deleted and re-appearing on the next scan. Only `false` excludes a model:
   * every list stored before this existed has no flag at all and must keep
   * working.
   */
  enabled?: boolean;
  /** Verdict from the last time this single model was tested. */
  lastTest?: ModelTestResult;
  /**
   * Context window (input tokens) this model accepts, when known.
   *
   * Null/absent means "unknown", which routing treats as "do not touch" — a
   * model whose window was never discovered is never reordered for fear of
   * breaking a combo that worked before the field existed. See
   * `src/strategies/contextWindow.ts`.
   */
  contextWindow?: number | null;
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
  /**
   * Reasoning effort to send when the caller named none.
   *
   * Some backends pick the *heaviest* reasoning level on their own when the
   * request says nothing, and a reasoning model spends that budget before it
   * emits a single visible token — so a request carrying a normal `max_tokens`
   * comes back as one short sentence. Those are CLI backends being asked to
   * serve a plain API client they were never told about, and they have no way
   * to know the caller did not want agent-grade thinking.
   *
   * A caller that sent `reasoning_effort` or `reasoning` always wins; this only
   * speaks for the requests that left the choice open. Absent means "let the
   * endpoint decide", which is right for every provider whose default is
   * already sane.
   */
  defaultReasoningEffort?: string;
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
  /**
   * A redirect URI the provider accepts only verbatim, hosted on a temporary
   * loopback listener for the length of the login.
   *
   * Normally a redirect is `publicBaseUrl()/api/oauth/callback` and the provider
   * accepts it because installed-app clients may name any loopback port
   * (RFC 8252 §7.3). A client registered for one specific CLI does not: OpenAI's
   * Codex client allow-lists `http://localhost:1455/auth/callback` and nothing
   * else, so brouter has to answer on that exact port instead. See
   * `src/oauth/loopback.ts`; it requires the browser to be on this machine, which
   * is what `fallback` exists for.
   */
  loopbackRedirect?: { port: number; path: string; host?: string };
  /** Required for the device flow. */
  deviceCodeUrl?: string;
  /**
   * Required for the external-link flow. `stateUrl` is POSTed to for a
   * `{ state, authUrl }` pair; `tokenPollUrl` is GET-polled with that state until
   * the token arrives. See `src/oauth/externalLink.ts`.
   */
  stateUrl?: string;
  tokenPollUrl?: string;
  /**
   * An endpoint that names the account a finished sign-in belongs to (uid,
   * enterprise), asked with the token once it arrives. Its absence simply means
   * the login is not enriched; the connection still works.
   */
  accountUrl?: string;
  /**
   * Params appended to the consent URL the provider hands back. Some sign-in
   * pages expect a client `version` and a per-attempt session id before they
   * track the attempt the token poll is watching.
   */
  consentParams?: Record<string, string>;
  /**
   * A refresh endpoint that does not speak the RFC 6749 `refresh_token` grant.
   *
   * CodeBuddy takes the refresh token in a header of its own and expects a plugin
   * marker, so it cannot go through `refreshToken()`. When this is set, refresh
   * uses `refreshExternalLink()` instead. Absent means the ordinary grant.
   */
  refreshUrl?: string;
  /** Header carrying the refresh token for `refreshUrl` (default `X-Refresh-Token`). */
  refreshHeader?: string;
  /**
   * Headers every auth call of this provider needs, independent of the token —
   * the tenant/domain marker CodeBuddy routes by, in practice.
   */
  staticHeaders?: Record<string, string>;
  /** Value sent as `?platform=` on the external-link calls (default `"CLI"`). */
  platform?: string;
  /**
   * A provider whose sign-in finishes in two steps: the device/PKCE grant
   * returns the *issuer's* token, which still has to be traded at the product's
   * own API for the account's pair. Cline is the case — a WorkOS token is not
   * what its gateway takes — and the trade is named here so the service knows to
   * make it. Absent means the grant's token is the credential.
   */
  postExchange?: "cline" | "factory";
  /**
   * A provider whose token *refresh* is not the RFC 6749 form-encoded grant even
   * though its login is ordinary. Perch's Supabase project refreshes with a JSON
   * body, and `refreshToken()` sends a form body — so the refresh is dispatched
   * to the provider's own code. Named separately from `postExchange`, which is
   * about a login step, because Perch's login needs no second step at all.
   */
  refreshProtocol?: "perch";
  /**
   * The `zcode` flow: which platform to sign in to ("zai" or "bigmodel"), which
   * decides the flow's own host and the business API it resolves against. The
   * flow is bespoke because the handshake returns a session token that still has
   * to be exchanged for an account's key (or recognised as the Start Plan), and
   * because the poll is keyed on a flow id the provider mints rather than a
   * device code or a state.
   */
  zcodeSite?: "zai" | "bigmodel";
  /**
   * How the device flow talks to the provider. "standard" is RFC 8628 — a
   * form-encoded device_code grant, which is what GitHub and xAI use. "openai"
   * is ChatGPT's own account-device flow: JSON endpoints that hand back an
   * authorization code to finish with PKCE, used to avoid the fixed
   * localhost:1455 redirect its browser login demands. Absent means "standard".
   */
  deviceProtocol?: "standard" | "openai";
  /**
   * How a login behaves when brouter is hosted at a public URL. Some installed
   * app clients are pinned to localhost; only choose a device fallback when the
   * provider's client is actually registered for that grant.
   *
   * "manual" is for the client that is pinned to localhost *and* has no device
   * grant: the consent page is opened on the user's own machine, the redirect
   * lands on their loopback (where nothing is listening, which is expected), and
   * they paste the URL they landed on back into the dashboard. Requires
   * `manualRedirect` to say which URI that will be. See `completeManualLogin`.
   */
  publicDeployment?: "device" | "unsupported" | "manual";
  /**
   * The redirect URI used by a "manual" public deployment.
   *
   * It has to be a loopback address even though nothing listens on it: the
   * client was registered as an installed app, and Google only accepts
   * `http://localhost:PORT` for those — a port the browser on the user's own
   * machine will fail to reach, which is exactly why the URL is pasted back by
   * hand rather than delivered to a listener here.
   *
   * The port must be one the client's registration accepts. For GCIS/Google
   * desktop clients any loopback port is allowed (RFC 8252 §7.3), so matching
   * the port the provider's own CLI uses is the safe choice.
   */
  manualRedirect?: { port: number; path: string; host?: string };
  /**
   * A second grant to try when this one cannot even be started.
   *
   * Not a retry: it is for the case where the environment rules the primary grant
   * out entirely — a loopback redirect whose port is taken, or a browser that is
   * not on this machine. Both of Codex's grants have a precondition the other
   * does not, so between them a sign-in almost always works.
   */
  fallback?: ProviderOAuthConfig;
  scopes: string[];
  codeChallengeMethod?: "S256" | "plain";
  refreshLeadMs?: number; // refresh this many ms before expiry
  trackRefreshAt?: boolean; // stamp lastRefreshAt for staleness tracking
  /** Extra params appended to the authorize URL. */
  extraAuthParams?: Record<string, string>;
}

export interface RegistryEntry {
  /** Email/password sign-in that stores a session token, without OAuth refresh. */
  accountLogin?: boolean;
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
   * This provider's endpoint is not fixed — the user has to say where it is.
   *
   * True for the compatible entries, whose whole point is that one entry serves
   * any server, and for a provider whose account carries part of the address
   * (Sim's workspace, which rides the Base URL). The dashboard reads it to show
   * a Base URL field on the Add-a-key form, which is otherwise only offered to
   * the compatible entries by name.
   */
  needsBaseUrl?: boolean;
  /**
   * This entry stands for *any* server of its wire format, not one fixed vendor.
   *
   * The compatible entries (`custom`, `custom-anthropic`, `custom-responses`)
   * each cover a whole class of self-hosted servers, so a connection under one
   * needs its own endpoint URL, name and model prefix — several of them coexist
   * under the same registry id. A connection under a fixed provider like `groq`
   * has none of that. The API and dashboard read this flag rather than
   * enumerating the ids, so adding a fourth format is a registry entry alone.
   */
  compatibleEndpoint?: boolean;
  /**
   * A caveat worth knowing before picking this provider, shown in the dashboard
   * and used as the hint when its credentials are rejected. For the handful of
   * providers whose access rules cannot be met by a router, this is the only
   * honest thing to show instead of an unexplained 401.
   */
  note?: string;
  /**
   * That signing in here means presenting another application's identity, and
   * that the provider's terms may not permit it.
   *
   * Kept apart from `note` because the two answer different questions and are
   * read at different moments. `note` is operational — "this login will not
   * reach the models you expect", "you will have to paste a URL back" — and
   * belongs next to the button that starts the sign-in. This is a statement
   * about the account itself: what the connection is technically doing, which
   * terms govern it, and what the user stands to lose. Mixing the two produced
   * a paragraph that was too long to read and too vague to act on, and it left
   * the operational half buried.
   *
   * Set only where brouter really does present another client's credentials —
   * a User-Agent, an editor version, another product's OAuth client id. A
   * provider that accepts a plain API key needs none of this.
   */
  tosWarning?: string;
  /**
   * Keep the entry out of the "add a provider" pickers while still resolving by
   * id/alias — so a connection already made under it keeps working and rendering,
   * but no one is offered it for a new one. Use it for a provider that has been
   * retired because the vendor forbids third-party use: the code stays, the
   * invitation goes. Perch is the case (see its registry note).
   */
  hidden?: boolean;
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
  /**
   * A name for the endpoint this connection points at, when that endpoint is a
   * self-hosted or gateway server rather than a known provider.
   *
   * Only meaningful for the "openai-compatible" and "Anthropic-compatible"
   * entries, where one registry entry stands for every server of that shape: it
   * is what lets the dashboard say "MiniMax" instead of showing two dozen cards
   * all labelled "OpenAI-compatible" and distinguishable only by URL. Named at
   * the endpoint level because that is what it describes — adding a second key
   * to the same gateway reuses the name rather than asking for it again.
   *
   * Empty for every other provider, whose display name already identifies it.
   */
  endpointName: string;
  /**
   * The prefix this endpoint's models are addressed under, as in
   * `minimax/deepseek-v4.1-flash`.
   *
   * Needed because the registry alias is `custom` for every compatible endpoint,
   * so two gateways serving the same model id produced the same
   * `custom/<id>` address and nothing downstream could tell them apart — not a
   * combo member, not a client's `model` field, not the `/v1/models` listing.
   *
   * It belongs to the *endpoint*, not to the key, and is stored on every
   * connection pointing at that URL for the same reason `endpointName` is: the
   * two describe the server, and the dashboard groups by URL. Adding a key to a
   * gateway inherits its prefix rather than choosing a new one, so one server's
   * models never answer to two addresses. Written through `PATCH /api/endpoints`,
   * which resolves the URL to all its connections.
   *
   * Assigned once, when the endpoint is created, and never rewritten: a combo
   * stores `prefix/model-id`, so changing it later would break every combo and
   * every client config that named one. Renaming the endpoint does not touch it
   * for the same reason — the display name is free to change, the address is not.
   *
   * Empty means "fall back to the registry alias", which is what every
   * connection created before this existed does, so their combos keep working.
   */
  modelPrefix: string;
  /**
   * Request headers this endpoint's server requires on every call.
   *
   * Some relays only serve a caller that identifies itself as one of a fixed set
   * of coding agents, and answer an anonymous HTTP client ("User-Agent: node",
   * which is what undici sends) with a refusal that names neither the header nor
   * the reason. There is nothing protocol-shaped to translate there, so the only
   * honest fix is to let the operator state the identity that server wants.
   *
   * Like `endpointName` and `modelPrefix`, this describes the *server*: one
   * `custom` registry entry stands for any number of gateways, so a second key on
   * the same URL inherits them rather than repeating the quirk. Sent on every
   * request — routed turns, the connection test, and the model scan — so what the
   * card reports is what traffic actually does.
   *
   * Merged *last*, over the headers the executor builds, which means these win
   * over the registry's defaults. That is also why the admin route refuses names
   * it owns (`authorization`, `content-type`, …): an override there would replace
   * the stored credential or the JSON body type rather than supplement it.
   *
   * Empty for a provider the registry already knows how to talk to, and for every
   * connection written before this column existed.
   */
  headers: Record<string, string>;
  proxyIds: string[]; // assigned proxy IDs
  proxyStrategy: "none" | "round-robin" | "random";
  /**
   * Fail hard — never fall through to the host's own address — whenever this
   * connection is pinned to a proxy.
   *
   * The point of assigning a proxy to an account is that the account never
   * talks to the provider from this host's IP. A proxy that is down used to be
   * silently bypassed for the direct route, which is the one outcome the
   * assignment was meant to rule out, so for an account-login connection the
   * pin has to mean "this egress or nothing". Only meaningful while
   * `proxyIds` is non-empty; a direct connection has nothing to be strict about.
   */
  proxyPinned: boolean;
  /**
   * A free-text note the operator attaches to this account's provider — who the
   * key is for, what plan it is on, a warning about its limit. Describes the
   * provider group the connection belongs to (its URL for a compatible endpoint,
   * its registry id otherwise), and is copied to every connection in that group
   * so the whole provider shows one note. Empty for a connection the operator has
   * not annotated.
   */
  note: string;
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
  /**
   * Per-connection request pacing. `null` means "use the default for this
   * connection's auth category" — see `resolvePacing`. Set to override it.
   */
  pacing: ConnectionPacing | null;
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

/**
 * How aggressively a connection's outbound traffic is shaped.
 *
 * Account-login providers (Gemini CLI, Grok, Codex, Copilot — the `oauth`
 * category) impersonate a coding CLI on a personal account, and a personal
 * account that suddenly fans out ten parallel calls, with no gap between them,
 * looks nothing like the one editor it is claiming to be. Pacing keeps that
 * traffic human-shaped. It is per connection because the right setting is a
 * judgement call the operator makes — a throwaway account wants it tight, a paid
 * seat can loosen it — and left unset it falls back to a per-category default
 * (see `resolvePacing`), so the protective behaviour is on without anyone having
 * to configure it. API-key connections default to no pacing at all.
 */
export interface ConnectionPacing {
  /** Requests allowed in flight at once. 0 = unlimited. */
  maxConcurrent: number;
  /** Floor delay (ms) between consecutive request starts. 0 = none. */
  minGapMs: number;
  /** Extra random delay (ms) added on top of the floor, so the cadence is not metronomic. */
  jitterMs: number;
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

export type ComboStrategy = "fallback" | "round-robin" | "fusion" | "weighted" | "cheapest";

export interface Combo {
  name: string; // primary key
  strategy: ComboStrategy;
  models: string[]; // ["provider/model-id", ...]
  judgeModel?: string; // for fusion
  stickyLimit?: number; // for round-robin
  tuning?: FusionTuning; // for fusion
  /** Per-model weights for the weighted strategy, index-aligned with models. */
  weights?: number[];
  /**
   * Per-model relative cost for the "cheapest" strategy, index-aligned with
   * `models`.
   *
   * A single blended figure the operator assigns each member — typically its
   * input price per million tokens, or a blend of input and output — used only
   * to *order* the members: the cheapest healthy model answers, and a failure
   * climbs the ladder to the next-cheapest. It is not billing (that is the
   * catalogue's job), just a ranking, so one number per member is enough.
   *
   * A member with no cost is treated as unknown and sorted last but still
   * usable — an unpriced model should never be silently dropped from a combo.
   */
  costs?: number[];
  description?: string;
  /** Rolling health/telemetry counters, per client request through this combo. */
  stats: ComboStats;
  createdAt: string;
  updatedAt: string;
}

/**
 * A combo's outcome counters, folded once per *client* request — not once per
 * upstream call.
 *
 * A combo makes several upstream calls per request (fallback tries the next
 * member, fusion fans out to a whole panel), and those per-call outcomes are
 * already the connection's stats and the usage log's job. What a combo does not
 * have anywhere is a "did the caller get an answer" figure: whether the combo,
 * as one unit, delivered. That is what these count, so a combo whose members
 * keep failing over into each other still reads as healthy while the fallback is
 * doing its job, and only turns red when the whole combo stops answering.
 */
export interface ComboStats {
  totalRequests: number;
  totalFailures: number;
  /** Exponential moving average of end-to-end request latency, ms. */
  avgLatencyMs: number;
  lastUsedAt: string | null;
  /** Consecutive failed requests — a combo currently not answering. */
  consecutiveFailures: number;
}

export const DEFAULT_COMBO_STATS: ComboStats = {
  totalRequests: 0,
  totalFailures: 0,
  avgLatencyMs: 0,
  lastUsedAt: null,
  consecutiveFailures: 0,
};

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
  /**
   * When the key stops working, ISO 8601. null = never expires. A key past its
   * expiry authenticates as cleanly rejected rather than silently ignored.
   */
  expiresAt: string | null;
  /**
   * Scoping. Both empty means "any model, any combo". If *either* is non-empty
   * the key is restricted: a direct/bare request must match `allowedModels`
   * (stored as `alias/model-id`, the picker's own value form) and a combo
   * request must name one of `allowedCombos`. Setting only combos therefore
   * also blocks bare models, which is the point of scoping a key to a combo.
   */
  allowedModels: string[];
  allowedCombos: string[];
  /** Hard caps on lifetime use. null = unlimited. */
  requestLimit: number | null;
  tokenLimit: number | null;
  /**
   * A spend ceiling for this key alone, in micro-USD. null = no cap. Distinct
   * from the account wallet: a user can budget an individual app ("$20, then
   * stop") without touching the balance every key draws on. Enforced at the key
   * gate against {@link spendMicros}, so a key that reaches it is refused like
   * one past its token cap.
   */
  spendLimitMicros: number | null;
  /** Running micro-USD this key has spent on paid combos, for the spend cap. */
  spendMicros: number;
  /**
   * Requests permitted per rolling minute. null = unlimited. Unlike the lifetime
   * caps above, this throttles a burst rather than exhausting the key: the
   * counter is per-process and resets after the window elapses.
   */
  rpmLimit: number | null;
  /** Running total of prompt+completion tokens, for the tokenLimit check. */
  tokensUsed: number;
  /**
   * The portal user who owns this key, or null for an operator/admin key.
   *
   * Null is every key that predates the portal and every key the admin dashboard
   * mints — those have no wallet and no catalogue restriction. A user's own key
   * carries their id, which scopes the per-user key list and the wallet/credit
   * gate on paid combos.
   */
  userId: string | null;
  createdAt: string;
}

// ────────────────────────────────────────────────────────────────────────────────
// User portal (multi-tenant accounts, wallet, catalogue)
// ────────────────────────────────────────────────────────────────────────────────

export type UserRole = "user" | "admin";
export type OAuthProviderId = "google" | "github";

export interface User {
  id: string;
  /** Lower-cased. Null for an account that only ever signed in with Google/GitHub. */
  email: string | null;
  displayName: string;
  role: UserRole;
  emailVerified: boolean;
  disabled: boolean;
  /** True when a password is set — an OAuth-only account has none. Never the hash itself. */
  hasPassword: boolean;
  /** This account's own shareable referral code, minted on first need. */
  referralCode: string | null;
  /** The user id that referred this account, set once at signup. Null otherwise. */
  referredBy: string | null;
  /** Wallet balance (micro-USD) below which a low-balance email is sent. Null = off. */
  lowBalanceThresholdMicros: number | null;
  /** When the current low-balance alert was last sent; cleared when topped back up. */
  lowBalanceNotifiedAt: string | null;
  /**
   * The UI language this account chose ("en" or "zh"), used for the portal and
   * for transactional email. Null means never chosen — the portal then keeps
   * whatever the browser last used, and email falls back to English.
   */
  locale: string | null;
  /**
   * Extra free-model tokens this account has been granted by redeeming gift
   * codes. Added to the operator's own free-token allowance when the gateway
   * checks the budget; separate from wallet credit, which gift codes can also
   * grant. 0 for every account that has redeemed none.
   */
  giftTokensGranted: number;
  createdAt: string;
  updatedAt: string;
}

/** A social identity linked to a {@link User}. */
export interface UserOAuthIdentity {
  provider: OAuthProviderId;
  providerUserId: string;
  userId: string;
  email: string | null;
  createdAt: string;
}

/**
 * A user's credit balance, in **micro-USD** (1 USD = 1_000_000 micros).
 *
 * Integer math on purpose: money in floating point accumulates rounding error
 * over many small per-request debits. Kept apart from the `users` row so a
 * payment gateway can post to it through the ledger without touching the profile.
 */
export interface Wallet {
  userId: string;
  balanceMicros: number;
  updatedAt: string;
}

export type CreditTxType = "topup" | "bonus" | "debit" | "adjustment" | "signup_grant";

/**
 * One immutable entry in the credit ledger — the audit trail every balance change
 * flows through. Online top-ups post the same kind of row a manual one does
 * (see `creditPaymentOrder` in `userRepos.ts`); the only difference is the
 * `ref`, which names the provider and the payment order.
 */
export interface CreditTransaction {
  id: string;
  userId: string;
  /** Signed: positive for a top-up/grant, negative for a debit. */
  amountMicros: number;
  type: CreditTxType;
  /** Free-form context: a usage row id, a combo name, or an admin note. */
  ref: string | null;
  balanceAfterMicros: number;
  createdAt: string;
}

export type CatalogVisibility = "public" | "hidden";
export type CatalogAccess = "free" | "paid";

/**
 * A combo published to the user-facing storefront.
 *
 * A projection over a `combos` row — it does not affect routing, only whether end
 * users can see the combo, whether it costs credit, and at what rate. Prices are
 * micro-USD per million tokens, split input/output so the two halves can be
 * priced apart the way providers bill them.
 */
export interface CatalogEntry {
  comboName: string;
  title: string;
  description: string;
  visibility: CatalogVisibility;
  access: CatalogAccess;
  priceInputPerMTokensMicros: number;
  priceOutputPerMTokensMicros: number;
  /**
   * Cache prices per million tokens, or null when the operator set none.
   *
   * Null is not zero: it means "apply the upstream convention" (a read at a
   * tenth of the input price, a write at a quarter more), while 0 is a
   * deliberate "charge nothing for cached tokens". See migration019.
   */
  priceCacheReadPerMTokensMicros: number | null;
  priceCacheWritePerMTokensMicros: number | null;
  /**
   * Total active-serving time the combo may accrue before it is auto-hidden,
   * in seconds. NULL (or 0) means unlimited.
   *
   * "Active" is not wall-clock: it advances only by the amount of time the combo
   * is handling requests, plus a short tail after each one (see
   * {@link idleTimeoutSecs}). A combo nobody calls never spends its budget.
   */
  timeBudgetSecs: number | null;
  /**
   * How long a single request keeps the combo "active" after it finishes, in
   * seconds. A request arriving within the window of another counts once; a gap
   * longer than the window adds only the window. Defaults to 60.
   */
  idleTimeoutSecs: number;
  /** Active-serving time accrued so far, in seconds. */
  activeTimeSecs: number;
  /** ISO timestamp of the last accrual tick, or null if none has run yet. */
  lastBudgetTickAt: string | null;
  /**
   * Requests-per-minute ceiling for this combo, or 0 for "use the platform
   * default". A positive value limits each API key to that many requests to
   * *this combo* per minute, independent of the key's own RPM cap.
   */
  rpmLimit: number;
  /**
   * Tokens-per-minute ceiling for this combo across all callers, or 0 for none.
   * Tokens are the shared upstream resource, so this one is global to the combo
   * rather than per key.
   */
  tpmLimit: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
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
  /**
   * The client IP the request arrived from, when one could be derived.
   *
   * Recorded so the Usage tab can show whether several accounts are the same
   * person behind one machine — the question that motivated the column. Null on
   * rows written before it existed, and whenever the deployment cannot see a
   * peer address (a harness with no socket). Trustworthy exactly to the degree
   * TRUST_PROXY is set correctly; see `clientIp()`.
   */
  clientIp?: string | null;
  status: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  /**
   * Prompt-cache accounting, when the upstream reported it.
   *
   * `cacheReadTokens` are input tokens served from a cached prefix (billed at a
   * steep discount); `cacheWriteTokens` are the tokens written into the cache on
   * a miss (Anthropic charges a small premium for these). Providers report them
   * apart from `promptTokens` — Anthropic's `input_tokens` already excludes both
   * — so they are logged separately rather than folded in, which is what lets
   * the Usage tab show how much a request actually saved. 0 when the provider
   * said nothing, and absent on rows written before the columns existed.
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /**
   * The part of `cacheWriteTokens` that went into a one-hour cache, priced at
   * twice input rather than 1.25x. Always a subset of the total; 0 elsewhere.
   */
  cacheWrite1hTokens?: number;
  /**
   * Micro-USD actually charged for this request, frozen when the row is written.
   *
   * The billing hook computes it once (from the combo's price at that moment) and
   * it is stored, so every spend figure — the per-key card, the Usage tab, exports —
   * sums a settled number rather than re-deriving cost from today's prices. That
   * keeps a key's spend matching the ledger even after a model is repriced.
   */
  costMicros?: number;
  /**
   * What the same request would have cost with no prompt cache, at charge time.
   * Stored beside {@link costMicros} so "cache saved" is measured on one price
   * basis and does not drift when the catalog is edited.
   */
  uncachedCostMicros?: number;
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
  /**
   * True when the provider's primary grant could not be started and its
   * `oauth.fallback` is running instead. Every later step — polling, the code
   * exchange — has to read the config that was actually used, not the entry's.
   */
  usedFallback?: boolean;
  /** Something the user needs to know to finish this particular login. */
  notice?: string;
  // pkce
  codeVerifier?: string;
  state?: string;
  redirectUri?: string;
  authUrl?: string;
  /**
   * True when the user has to hand back the redirect URL themselves because
   * nothing here can receive it. The dashboard shows a paste box instead of a
   * spinner, and `completeManualLogin` finishes the session.
   */
  manualCompletion?: boolean;
  // device
  deviceCode?: string;
  userCode?: string;
  verificationUri?: string;
  interval?: number;
  expiresAt?: number;
  /**
   * external-link: the `state` the provider minted for this login, which is what
   * the token poll is keyed on. Distinct from `state` above, which for PKCE is
   * this session's own id — here the value is the provider's, not ours.
   */
  authState?: string;
  /**
   * external-link/zcode: opaque per-login values the poll needs. `authState`
   * holds the provider's state (external-link) or its flow id (zcode); these
   * carry the rest — zcode's poll token and device id — so the session stays a
   * plain data object rather than growing a slot per provider.
   */
  flowExtra?: Record<string, string>;
  /**
   * Proxy the login itself is routed through, chosen at start from the proxies
   * assigned to the connection (a re-auth) or supplied by the caller (a fresh
   * sign-in). Kept on the session so the poll and the code exchange — a later
   * request than the one that began the login — egress from the same IP the
   * account will use for its traffic, instead of this host's own address.
   */
  proxyConfig?: ProxyConfig | null;
  /**
   * The proxies a fresh sign-in was started with, so the created connection is
   * pinned to the same egress the login used — the account then talks to the
   * provider from the IP it signed in from, not this host's. Empty for a
   * re-auth, whose connection already carries its own.
   */
  proxyIds?: string[];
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
  /**
   * Relative cost carried from the combo, used by the "cheapest" strategy to
   * order members. Absent means unpriced — sorted last, still routable.
   */
  cost?: number;
  /**
   * How this target is addressed, as the caller would write it.
   *
   * `provider` is the registry id, which for every compatible endpoint is the
   * same word — `custom` — so an error line built from it cannot tell two
   * gateways apart, and it is not what the caller typed either. Set when the
   * request arrived as `prefix/model` so a failure names the address that
   * failed; absent for registry aliases, where the two already agree.
   */
  address?: string;
  /**
   * Context window (input tokens) for this target's model, when known. Null/
   * absent means unknown; used only by context-aware routing to move a member
   * that cannot fit the request to the back of the chain.
   */
  contextWindow?: number | null;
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
